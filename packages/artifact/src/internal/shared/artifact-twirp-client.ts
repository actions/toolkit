import {HttpClient, HttpClientResponse, HttpCodes} from '@actions/http-client'
import {BearerCredentialHandler} from '@actions/http-client/lib/auth'
import {info, debug} from '@actions/core'
import {ArtifactServiceClientJSON} from '../../generated/index.js'
import {getResultsServiceUrl, getRuntimeToken} from './config.js'
import {getUserAgentString} from './user-agent.js'
import {NetworkError, UsageError} from './errors.js'
import {maskSecretUrls} from './util.js'

// The twirp http client must implement this interface
interface Rpc {
  request(
    service: string,
    method: string,
    contentType: 'application/json' | 'application/protobuf',
    data: object | Uint8Array
  ): Promise<object | Uint8Array>
}

class ArtifactHttpClient implements Rpc {
  private httpClient: HttpClient
  private baseUrl: string
  private maxAttempts = 5
  private baseRetryIntervalMilliseconds = 8000
  private retryMultiplier = 1.5
  private retryTimeoutMilliseconds = 120000

  constructor(
    userAgent: string,
    maxAttempts?: number,
    baseRetryIntervalMilliseconds?: number,
    retryMultiplier?: number
  ) {
    const token = getRuntimeToken()
    this.baseUrl = getResultsServiceUrl()
    if (maxAttempts) {
      this.maxAttempts = maxAttempts
    }
    if (baseRetryIntervalMilliseconds) {
      this.baseRetryIntervalMilliseconds = baseRetryIntervalMilliseconds
    }
    if (retryMultiplier) {
      this.retryMultiplier = retryMultiplier
    }

    this.httpClient = new HttpClient(userAgent, [
      new BearerCredentialHandler(token)
    ])
  }

  // This function satisfies the Rpc interface. It is compatible with the JSON
  // JSON generated client.
  async request(
    service: string,
    method: string,
    contentType: 'application/json' | 'application/protobuf',
    data: object | Uint8Array
  ): Promise<object | Uint8Array> {
    const url = new URL(`/twirp/${service}/${method}`, this.baseUrl).href
    debug(`[Request] ${method} ${url}`)
    const headers = {
      'Content-Type': contentType
    }
    try {
      // A lost response doesn't tell us whether a write already took effect.
      const retryNetworkErrors =
        method === 'ListArtifacts' || method === 'GetSignedArtifactURL'
      const {body} = await this.retryableRequest(
        async () => this.httpClient.post(url, JSON.stringify(data), headers),
        retryNetworkErrors
      )

      return body
    } catch (error) {
      const message = `Failed to ${method}: ${error.message}`
      if (error instanceof NetworkError) {
        error.message = message
        throw error
      }
      throw new Error(message)
    }
  }

  async retryableRequest(
    operation: () => Promise<HttpClientResponse>,
    retryNetworkErrors: boolean
  ): Promise<{response: HttpClientResponse; body: object}> {
    let attempt = 0
    let errorMessage = ''
    let rawBody = ''
    let totalRetryWaitMilliseconds = 0
    while (attempt < this.maxAttempts) {
      let isRetryable = false
      let retryAfterSeconds: number | undefined
      let networkError: NetworkError | undefined

      try {
        const response = await operation()
        const statusCode = response.message.statusCode
        if (statusCode === HttpCodes.TooManyRequests) {
          retryAfterSeconds = this.getRetryAfterSeconds(response)
        }
        rawBody = await response.readBody()
        debug(`[Response] - ${response.message.statusCode}`)
        debug(`Headers: ${JSON.stringify(response.message.headers, null, 2)}`)
        const body = JSON.parse(rawBody)
        maskSecretUrls(body)
        debug(`Body: ${JSON.stringify(body, null, 2)}`)
        if (this.isSuccessStatusCode(statusCode)) {
          return {response, body}
        }
        isRetryable = this.isRetryableHttpStatusCode(statusCode)
        errorMessage = `Failed request: (${statusCode}) ${response.message.statusMessage}`
        if (body.msg) {
          if (UsageError.isUsageErrorMessage(body.msg)) {
            throw new UsageError()
          }

          errorMessage = `${errorMessage}: ${body.msg}`
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          debug(`Raw Body: ${rawBody}`)
        }

        if (error instanceof UsageError) {
          throw error
        }

        if (NetworkError.isNetworkErrorCode(error?.code)) {
          networkError = new NetworkError(error.code)
          // Keep the original error out of enumerable properties, like Error.cause.
          Object.defineProperty(networkError, 'cause', {value: error})
          if (!retryNetworkErrors) {
            throw networkError
          }
        }

        isRetryable = true
        errorMessage = networkError?.code ?? error.message
      }

      if (!isRetryable) {
        throw new Error(`Received non-retryable error: ${errorMessage}`)
      }

      if (attempt + 1 === this.maxAttempts) {
        throw (
          networkError ??
          new Error(
            `Failed to make request after ${this.maxAttempts} attempts: ${errorMessage}`
          )
        )
      }

      const retryTimeMilliseconds =
        retryAfterSeconds !== undefined
          ? retryAfterSeconds * 1000
          : this.getExponentialRetryTimeMilliseconds(attempt)
      if (
        totalRetryWaitMilliseconds + retryTimeMilliseconds >
        this.retryTimeoutMilliseconds
      ) {
        throw (
          networkError ??
          new Error(
            `Retry wait of ${retryTimeMilliseconds} ms would exceed the maximum total retry wait of ${this.retryTimeoutMilliseconds} ms: ${errorMessage}`
          )
        )
      }
      info(
        `Attempt ${attempt + 1} of ${
          this.maxAttempts
        } failed with error: ${errorMessage}. Retrying request in ${retryTimeMilliseconds} ms...`
      )
      await this.sleep(retryTimeMilliseconds)
      totalRetryWaitMilliseconds += retryTimeMilliseconds
      attempt++
    }

    throw new Error(`Request failed`)
  }

  isSuccessStatusCode(statusCode?: number): boolean {
    if (!statusCode) return false
    return statusCode >= 200 && statusCode < 300
  }

  isRetryableHttpStatusCode(statusCode?: number): boolean {
    if (!statusCode) return false

    const retryableStatusCodes = [
      HttpCodes.BadGateway,
      HttpCodes.GatewayTimeout,
      HttpCodes.InternalServerError,
      HttpCodes.ServiceUnavailable,
      HttpCodes.TooManyRequests
    ]

    return retryableStatusCodes.includes(statusCode)
  }

  // Only positive integer seconds are supported, not HTTP-date values.
  getRetryAfterSeconds(response: HttpClientResponse): number | undefined {
    const header = response.message.headers['retry-after']
    const value = (Array.isArray(header) ? header[0] : header)?.trim()
    if (value === undefined || !/^\d+$/.test(value)) {
      return undefined
    }

    const parsed = parseInt(value, 10)
    return !isNaN(parsed) && parsed > 0 ? parsed : undefined
  }

  async sleep(milliseconds: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, milliseconds))
  }

  getExponentialRetryTimeMilliseconds(attempt: number): number {
    if (attempt < 0) {
      throw new Error('attempt should be a positive integer')
    }

    if (attempt === 0) {
      return this.baseRetryIntervalMilliseconds
    }

    const minTime =
      this.baseRetryIntervalMilliseconds * this.retryMultiplier ** attempt
    const maxTime = minTime * this.retryMultiplier

    // returns a random number between minTime and maxTime (exclusive)
    return Math.trunc(Math.random() * (maxTime - minTime) + minTime)
  }
}

export function internalArtifactTwirpClient(options?: {
  maxAttempts?: number
  retryIntervalMs?: number
  retryMultiplier?: number
}): ArtifactServiceClientJSON {
  const client = new ArtifactHttpClient(
    getUserAgentString(),
    options?.maxAttempts,
    options?.retryIntervalMs,
    options?.retryMultiplier
  )
  return new ArtifactServiceClientJSON(client)
}
