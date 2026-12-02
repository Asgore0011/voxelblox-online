# DonationAlerts automatic coin credit

The game server accepts coin packages only through a server-created order. The player chooses a package in the game, copies the unique `VXB-...` code, sends the exact RUB amount shown, and pastes that code into the DonationAlerts donation message.

## Server configuration

1. Register an OAuth application in DonationAlerts.
2. Authorize the application with the `oauth-donation-index` scope. The server reads donation records from the DonationAlerts API; a public tipping-page URL alone does not grant API access.
3. Put the resulting **access token** into the online server's environment as `DONATIONALERTS_ACCESS_TOKEN`.
4. Redeploy/restart the `voxelblox-online` service.

Keep the token private. Do not put it in the Android app, website JavaScript, GitHub, or a chat message. If the access token expires or is revoked, replace it in the service environment.

## Supported packages

| Coins | Exact donation amount |
|---:|---:|
| 100 | 79 RUB |
| 200 | 159 RUB |
| 500 | 400 RUB |
| 700 | 640 RUB |
| 1,000 | 900 RUB |

Orders expire after 24 hours. The server checks new donation records about every 30 seconds, requires RUB and the exact package amount, matches the unique order code in the donation message, and records the DonationAlerts donation ID so one payment cannot be credited twice.

If the API token is missing or lacks `oauth-donation-index`, automatic credit is disabled and the game displays a warning. Offline mode cannot verify real payments; use the online server for donations.
