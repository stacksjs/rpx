import type { CleanupOptions, ProxyOptions, TlsConfig } from '@stacksjs/rpx'

export interface RpxPluginDeps {
  startProxies?: (options?: ProxyOptions) => Promise<void>
  cleanup?: (options?: CleanupOptions) => Promise<void>
}

export interface RpxPluginOptions {
  /**
   * Enable/disable the plugin
   * @default true
   */
  enabled?: boolean

  /**
   * The domain to use instead of localhost:port
   * @example 'my-app.test', 'awesome.localhost'
   * @default '$projectName.localhost'
   */
  domain?: string

  /**
   * Local upstream port to proxy when using `RpxBunPlugin` standalone.
   * When using `serveWithRpx()`, the bound `Bun.serve` port is detected automatically.
   */
  port?: number

  /**
   * SSL/TLS configuration
   * - true: uses default SSL config
   * - false: disables SSL
   * - object: custom SSL configuration
   * @default false
   */
  https?: boolean | Partial<TlsConfig>

  /**
   * Cleanup options
   * - true: cleanup everything
   * - false: cleanup nothing
   * - object: cleanup specific items
   * @default { hosts: true, certs: false }
   * @example { hosts: true, certs: true }
   */
  cleanup?: boolean | {
    hosts?: boolean
    certs?: boolean
  }

  /**
   * By default, URLs ending with .html are served as-is.
   * However, some users may prefer "Clean URLs" without the .html extension
   * for example, example.com/path instead of example.com/path.html.
   * @default false
   */
  cleanUrls?: boolean

  /**
   * Change the origin of the Host header to the target URL.
   * @default false
   */
  changeOrigin?: boolean

  /**
   * Enable verbose logging
   * @default false
   */
  verbose?: boolean

  /** Optional dependency injection hooks (primarily for testing). */
  _deps?: RpxPluginDeps
}

export interface ServeFunction {
  (options?: Record<string, unknown>): {
    start: (...args: unknown[]) => Promise<{ port: number }>
    stop: () => Promise<void>
  }
}

export interface PluginBuilder {
  serve?: ServeFunction
}

export interface SudoCheckOptions {
  domain: string
  https: boolean | Partial<TlsConfig>
  verbose?: boolean
}

export type { TlsConfig }
