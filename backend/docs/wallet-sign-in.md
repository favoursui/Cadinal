# Wallet sign-in

Optional EIP-4361 (SIWE) message authentication for QMS Testnet (19480). Connecting and swapping do not require login. This adds a signed session only; Profile permissions and protected application features are not implemented yet. No JWT, private key storage or blockchain transaction is involved.

Enable `WALLET_AUTH_ENABLED=true` on the backend with `REDIS_URL` and an exact `CORS_ORIGIN`. Startup fails if auth is enabled without Redis or the frontend origin. Redis 6.2+ is required for atomic GETDEL; Compose uses Redis 7. Failures deny authentication instead of falling back to memory.

The frontend needs server-side `AUTH_ORIGIN` matching `CORS_ORIGIN`, and `AUTH_API_BASE_URL` or the existing `NEXT_PUBLIC_API_BASE_URL` pointing to the API. Auth requests go through the Next.js `/api/auth/[action]` proxy. Keep a Next.js server running; a static export cannot serve authentication. The browser cookie belongs to the frontend domain, so a separate Railway API domain does not require third-party cookies. The proxy accepts only the four auth actions, forwards only Cardinal auth cookies, rejects cross-origin writes, and does not follow upstream redirects.

Local configuration: both origins are `http://127.0.0.1:3000`. Open that exact URL. HTTPS deployments use `__Host-` cookies with Secure, HttpOnly, SameSite=Lax and Path=/; local HTTP uses HttpOnly/SameSite=Lax cookies without Secure. Never deploy with a localhost origin. For ngrok, set both origins to the current HTTPS tunnel origin and restart both servers.

Backend endpoints:

- POST `/v1/auth/challenge`: `{address}`. Issues an exact server-generated SIWE message and a browser-bound challenge cookie. Five-minute expiry.
- POST `/v1/auth/verify`: `{message, signature}`. Consumes the challenge atomically, validates the exact issued message and signer, rotates the session and returns `{address, chainId, expiresAt}`. A failed verification consumes the challenge too.
- GET `/v1/auth/session`: returns current session identity or 401.
- POST `/v1/auth/logout`: revokes the session/challenge and expires both cookies.

Every auth request must carry the configured Origin (the frontend proxy supplies it). Writes have a 10-per-minute route limit in addition to shared API protection. Proxy traffic shares an API source address unless deployment trusted-proxy handling is configured; size rate limits for the deployment rather than blindly trusting forwarded headers.

Sessions expire after eight hours, are stored only in Redis under hashes of random 256-bit cookie tokens, and are checked against explicit expiry timestamps. They are not automatically renewed. Raw signatures and cookies must not be logged. Clear Redis auth records to revoke all sessions; clearing unrelated quote state is unnecessary. Wallet disconnect/account/network changes trigger sign-out; an offline failure is shown to the user and server expiry still applies.

This first version supports EOA personal_sign signatures only, not ERC-1271 smart-contract-wallet or counterfactual account signatures. Each wallet prompt is explicitly initiated by the user. Any future protected endpoint must resolve the session in Redis, authorize the stored identity, and enforce origin/CSRF protections; client-side signed-in UI is not authorization.

Validation: `npm run test:auth`, `npm test`, `npm run typecheck`, `npm run build` in backend; `npm run test:auth`, `npm run test:wallet`, lint/typecheck/build in frontend.
