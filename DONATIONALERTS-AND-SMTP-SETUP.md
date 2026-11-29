# VoxelBlox: SMTP and DonationAlerts setup

This document describes the server configuration for the mail and coin-purchase backend.

## SMTP mail

Set these environment variables on the hosting provider (never commit their values):

- `SMTP_HOST`: SMTP server hostname
- `SMTP_PORT`: usually `465` (implicit TLS) or `587` (STARTTLS)
- `SMTP_USER`: SMTP login
- `SMTP_PASS`: SMTP password or provider-generated app password
- `SMTP_FROM`: verified sender address (optional; defaults to `SMTP_USER`)
- `SMTP_SECURE`: optional; `1` for implicit TLS, `0` for STARTTLS

When `SMTP_HOST` is missing, the server logs a configuration warning and email linking is rejected instead of falsely reporting that a code was sent. Password-reset requests continue to return the same generic response to avoid account enumeration; the server logs delivery failures.

After setting variables, restart/redeploy the service and test linking an email address with a mailbox you control.

## DonationAlerts coin orders

The server supports these fixed RUB packages:

| Package | Price | Coins |
|---|---:|---:|
| coins100 | 79 RUB | 100 |
| coins200 | 159 RUB | 200 |
| coins500 | 400 RUB | 500 |
| coins700 | 640 RUB | 700 |
| coins1000 | 900 RUB | 1,000 |

Set the following variables on the hosting provider:

- `DONATIONALERTS_ACCESS_TOKEN`: OAuth access token for the DonationAlerts account that receives the donations. Keep it private.
- `DONATIONALERTS_DONATION_URL`: optional public donation page; defaults to the VoxelBlox DonationAlerts page.
- `DONATIONALERTS_POLL_MS`: optional polling interval; defaults to 20,000 ms (minimum 15,000 ms).

The OAuth application must be authorized with the `oauth-donation-index` scope. The server reads the authenticated account's donation list from `GET https://www.donationalerts.com/api/v1/alerts/donations`.

A player creates an order while signed in. The server chooses the package price and coin amount, generates a unique `VBX-...` reference, and returns the amount and donation URL. The player must include that reference in the donation message/comment and send the exact RUB amount for the selected package.

The server credits the account only when a DonationAlerts API record contains the reference, the exact amount and RUB currency, the order has not expired, and the donation ID has not already been used. The order is marked paid before the account is saved, and a notification is sent to active game sessions.

Important:
- Never put the OAuth token in the APK, frontend JavaScript, GitHub source, or a public issue.
- Never credit coins from a client callback, screenshot, username, or unverified comment.
- The DonationAlerts token is a server secret and must be configured in the host's protected environment-variable settings.
- DonationAlerts documents the `oauth-donation-index` scope for reading donations and the `GET /api/v1/alerts/donations` endpoint. If the API returns 401/403, re-authorize the OAuth app with that scope and replace the server token.
- Test with a small donation first, then verify the order status and coin balance before enabling the feature for all players.
