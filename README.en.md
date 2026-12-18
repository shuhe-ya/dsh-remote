# dsh-remote

<p align="center">
  <a href="https://www.npmjs.com/package/@xgone/dsh-remote"><img src="https://img.shields.io/npm/v/%40xgone%2Fdsh-remote?logo=npm&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@xgone/dsh-remote"><img src="https://img.shields.io/npm/dm/%40xgone%2Fdsh-remote?logo=npm&label=downloads" alt="npm monthly downloads"></a>
  <a href="https://github.com/xgone/dsh-remote/actions/workflows/test.yml"><img src="https://github.com/xgone/dsh-remote/actions/workflows/test.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/xgone/dsh-remote?label=license" alt="MIT license"></a>
</p>

<p align="center"><strong>English</strong> · <a href="README.md">中文</a></p>

**Securely expose the DeepSeek Harness Web UI to remote browsers** with a login gate, MFA/TOTP, role-based access, and an in-browser remote file panel. Users sign in from an external browser; correctly configured remote deployments use DSH's in-browser workspace dialog.

> Designed for environments where `dsh web` already works locally. The plugin keeps the service on loopback by default; public access still requires an HTTPS reverse proxy or a secure tunnel.

## Contents

- [Features](#features)
- [Getting started](#getting-started)
- [Remote access](#remote-access)
- [Configuration](#configuration)
- [Headless servers](#headless-servers-no-local-browser)
- [FAQ](#faq)
- [Documentation](#documentation)
- [Development and tests](#development-and-tests)
- [Uninstall](#uninstall)
- [Known limitations](#known-limitations)

## Features

- **Login gate**: unauthenticated requests to every path are sent to the login page; `/api` and WebSocket traffic require a valid session. Passwords are scrypt-hashed, failed logins are rate limited, and the first admin is loopback-only.
- **MFA / TOTP**: works with Google Authenticator, 1Password, Authy, and other standard authenticators; supports QR binding and 10 one-time backup codes. An admin can disable MFA for an account.
- **Sessions and roles**: signed, persistent session cookies. This hardened build only supports admin-only mode; non-admin roles cannot be enabled.
- **Remote file panel**: preview code, Markdown, images, PDF, video, audio, text, directories, and extracted `.docx` text in a right-side panel. Unsupported files download directly. Only the DSH home and working directories are readable by default; admins can add allowed roots.
- **Remote access**: works behind nginx, SSH tunnels, Tailscale, Frp, Cloudflare Tunnel, and similar transports with end-to-end WebSocket events.
- **Browser-native workspace flow**: preserves DSH's adaptive directory picker. Correctly configured remote deployments use an in-browser dialog; an attended local desktop may use the native picker.
- **Localized and lightweight**: follows DSH light / dark theme and language, with English and Chinese UI; remote responses are gzipped by default and hashed assets work well with edge caches.

## Getting started

The hardened `0.3.5-dsh6` build supports DSH `^0.3.0-rc.3`. Compatibility tests cover the real WebServer, Connection, frontend-static, Gateway, and directory picker from both `0.3.0-rc.3` and `0.3.0-rc.4`. Keep an older tag for older DSH installations. Upgrading preserves accounts, MFA, and session data.

This release fixes workspace creation/selection by removing the obsolete directory-picker replacement patch. Both rc.3 and rc.4 already register the browser surface Factories; the adaptive row owns the workspace directory flows and must not be replaced by the old standalone browser row. Existing native authentication, source checks, replay protection, revocation, session lifetime, and the no-idle-timeout policy remain unchanged.

Add the public authority to Connection `trustedHosts` (for example `dsh web --trusted-host dsh.example.com`); DSH still performs source checks. SSH port forwarding still requires plugin login. An upgrade preserves the existing `enabled` setting and never re-enables a disabled gate automatically. Arrange installation and service restart outside the active session.

### 1. Install

> `0.3.5-dsh6` is currently an unreleased fix. The version-pinned command below requires publishing the `v0.3.5-dsh6` tag first.

```sh
dsh plugin --profile web add github:shuhe-ya/dsh-remote#v0.3.5-dsh6
```

If your profile's `cordis.patch.yml` contains the manual workaround that re-enables `directory-picker` and disables `directory-picker-browse` / `directory-picker-browse-ui`, you can remove those three overrides after upgrading. Preserve the `remote` row and other settings. Leaving the two obsolete targets only produces skipped-target warnings, not duplicate plugins. Do not delete account data to fix workspace selection.

### 2. Restart `dsh web`

Patches cannot hot-reload, so restart after installing or upgrading:

```sh
dsh web
```

### 3. Create the first admin

Open `http://127.0.0.1:3080` in a local browser. The first visit enters bootstrap mode: enter a username and password (at least 10 characters) to create the first admin, then you are signed in automatically.

> Server without a local browser? See [headless servers](#headless-servers-no-local-browser).

### 4. Bind MFA (recommended)

Go to **Settings → Auth & Accounts → Two-factor authentication (MFA) → Enable**, scan the QR code with your authenticator, and enter the 6-digit code. Save the 10 backup codes first.

### 5. Enable remote access

Verify local login and MFA first, then configure a reverse proxy or tunnel as described in [Remote access](#remote-access). External access must forward WebSockets; HTTPS deployments must also set `session.secure: true`.

## Remote access

`dsh web` listens on the loopback address by default. Expose it through a reverse proxy or tunnel, and do not publish an unencrypted service port directly to the Internet.

The following nginx example preserves the WebSocket upgrade headers:

```nginx
server {
  listen 8443 ssl;
  server_name dsh.example.com;
  ssl_certificate     /etc/letsencrypt/live/dsh.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/dsh.example.com/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:3080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header Origin $http_origin;
  }
}
```

SSH reverse tunnels, Tailscale, Frp, and Cloudflare Tunnel work the same way. For HTTPS deployments, set `session.secure` to `true` in the configuration.

## Configuration

Edit the `config` of the `remote` row in `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- id: remote
  config:
    enabled: true          # false = disable the gate (escape hatch if locked out)
    session:
      secure: false        # set true for HTTPS deployments
    bootstrap:             # optional: only while the account store is empty
      username: admin
      password: 'replace-with-a-strong-password'
```

| Option | Default | Purpose |
|---|---:|---|
| `enabled` | `true` | Enable or disable the login gate; restart `dsh web` after changing it. |
| `session.secure` | `false` | Set `true` for HTTPS so session cookies are sent only over secure connections. |
| `adminOnly` | `true` | Fixed to `true` (single-admin mode); not configurable in this build. |
| `bootstrap` | unset | Provision the first admin on a headless server; remove the plaintext password after the first login. |

See [docs/REFERENCE.md](docs/REFERENCE.md#13-full-configuration-reference) for sessions, MFA, rate limiting, gzip, the file panel, allowed roots, and all other options.

### Headless servers (no local browser)

Add the `bootstrap` block above to `cordis.patch.yml` and restart. The first admin is provisioned at startup, equivalent to local bootstrap. Remove the plaintext password after the first login and bind MFA.

## FAQ

| Symptom | Fix |
|---|---|
| No login page after install | Restart `dsh web`; confirm `@xgone/dsh-remote` is in the bundles list. |
| 403 when creating the admin | The first admin is loopback-only: use a local browser or reach `127.0.0.1` through `ssh -L`; on a headless server use `bootstrap`. |
| Locked out | Set `enabled: false` in `cordis.patch.yml` and restart; or delete `$DSH_HOME/auth/store.json` to re-enter bootstrap mode. |
| Lost MFA / phone | As admin, go to **Settings → Auth & Accounts → that account** and disable MFA. |
| File panel reports `outside-roots` | Go to **Settings → Auth & Accounts → Allowed directories** and add the directory. The change applies immediately. |
| After a dsh upgrade every `/api` call returns 401 despite a successful login | Upgrade this plugin (≥ 0.3.1) and **sign in once more**; see [CHANGELOG](CHANGELOG.md). |
| After a dsh upgrade clicking a file path does nothing / never opens the sidebar | Upgrade this plugin (≥ 0.3.2) and restart `dsh web`; see [CHANGELOG](CHANGELOG.md). |
| Settings pages misbehave / popups return after a dsh upgrade | Upgrade this plugin first; compatibility fixes for new DSH versions ship built-in. See [CHANGELOG](CHANGELOG.md). |
| Cannot create/select a workspace on DSH rc.3 / rc.4 | Upgrade to `0.3.5-dsh6` and restart DSH; do not insert the old directory-picker rows. Remove manual workaround overrides as described above. |
| Remote directory selection opens a dialog on the host display | Add the public authority to `trustedHosts`, launch DSH over SSH, or use a non-loopback bind. SSH forwarding alone does not change the Host's launch facts. An attended loopback desktop may intentionally resolve to native. |

## Documentation

- **Changelog**: [CHANGELOG.md](CHANGELOG.md) — version changes and upgrade compatibility fixes.
- **Technical reference**: [docs/REFERENCE.md](docs/REFERENCE.md) — architecture, implementation details, full configuration, and endpoint reference.
- **Cloudflare Tunnel deployment**: [docs/CLOUDFLARE-TUNNEL.en.md](docs/CLOUDFLARE-TUNNEL.en.md) — tunnel access without a public IP or open inbound ports.
- **npm package**: [@xgone/dsh-remote](https://www.npmjs.com/package/@xgone/dsh-remote).

## Development and tests

```sh
pnpm install
pnpm check
pnpm test
```

`pnpm test` runs syntax, bundle-patch, and security regression checks. Set `DSH_COMPAT_INSTALL` to the target `@deepseek-ai/dsh` CLI package directory and run `pnpm test:compat` for real-runtime integration tests; these tests explicitly skip without the anchor. They verify the published directory composition, browse listing/creation, registration of all three browser directory flows, native authentication, and Gateway compatibility. CI runs rc.3 and rc.4 separately. Test accounts, sessions, and created directories use independent temporary directories, never operator data. Browser registration checks do not replace manual UI interaction tests.

## Uninstall

```sh
dsh plugin --profile web remove @xgone/dsh-remote
```

Restart `dsh web` to remove the gate. Account data remains in `$DSH_HOME/auth/store.json`; delete that file separately for a complete reset.

## Known limitations

- Configuration changes require restarting `dsh web`; HMR is disabled on the web surface.
- All accounts share the same workspaces and session data. DSH core is single-tenant, so the plugin cannot isolate data; run one profile instance per person when isolation matters, for example `dsh --profile alice --port 3081`.

## License

[MIT](LICENSE)
