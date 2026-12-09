export interface WebAccount { id: string; displayName: string }

/** The page's side of the bridge's account calls. The refresh cookie is HttpOnly: nothing here can read a token. */
export interface WebAuthApi {
  /** Who the browser is signed in as, restored from the cookie. Rejects when the bridge or account service cannot be reached. */
  session(): Promise<{ user: WebAccount | null; notice: string | null }>;
  /** Rejects with the copy to show (wrong password, rate limited, unavailable). */
  login(login: string, password: string): Promise<WebAccount>;
  /** Ends the session; resolves with a notice when the account service could not be told. */
  logout(): Promise<{ notice: string | null }>;
}
