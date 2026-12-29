# Surge for voice and in-call SMS

A server admin can use an existing [Surge account](https://docs.surge.app/) as the installation's carrier, SMS sender or both. Workspaces using the default carrier share that account. Use an account dedicated to this installation. Surge SIP trunking and call handling require private beta access.

## Receive calls

1. Set `LIVEKIT_SIP_ENDPOINT` to the public SIP host. Add the signaling IP addresses or ranges supplied by Surge to `LIVEKIT_SIP_ALLOWED_ADDRESSES` and your firewall. Keep the entries for any other carriers in use. Follow the [LiveKit instructions](self-hosting.md) to apply changes to an existing trunk.
2. In Surge, prepare a dedicated trunk with one origination URI. For example, for `sip.example.org` use `sip:sip.example.org;transport=tcp`. With `LIVEKIT_SIP_TLS=on` or `require`, enable encryption on the trunk and use `sip:sip.example.org:5061;transport=tls`. If the endpoint includes a port, use that port. Linedesk checks the exact URI and encryption setting before it routes a number.
3. In **Server admin › Providers › Phone carrier**, connect Surge with your private API key, account ID and trunk ID. Select it as the active carrier. The connection test reads the account's trunks without placing a call.
4. Buy a US or Canadian number in **Assistant › Phone**. Routing replaces the number's existing call handling. Disconnecting a connected number rejects incoming calls until you configure another destination in Surge. Releasing a purchased number returns it to the carrier. Surge may require a different default number before release.

## Outbound calls and warm transfers

Create termination credentials on the same trunk. Set `TELEPHONY_PROVIDER=surge`, `SURGE_API_KEY`, `SURGE_ACCOUNT_ID`, `SURGE_TRUNK_ID`, `SURGE_SIP_USERNAME` and `SURGE_SIP_PASSWORD` in the environment for the agent's setup command. It reads these directly, even if you saved the provider in the web app. Protect these values like other server secrets.

Run `pnpm --filter @linedesk/agent setup-sip --outbound +15035550100` with **all** installation caller IDs in place of the example. This replaces the LiveKit trunk's number list. Repeat after adding numbers or rotating credentials. For forwarding checks, supply the SIP username and password to the API too, and reserve an unused account number for the check.

## Send texts during calls

Register each sender in Surge and attach the appropriate approved campaign. In **Server admin › Providers › In-call SMS**, select Surge, enter the private key and account ID, and list the approved numbers in E.164 format, separated by commas. Enable [in-call SMS](help/in-call-sms.md) for the workspace. The sender must match the number that received the call. A successful API response means Surge queued the text. Delivery receipts and inbound replies are outside this integration.

## Verify the setup

Call a test number, check two-way audio and caller ID, ask for a booking link and consent to the text. Confirm it arrives from the called number. Transfer the call to a person and verify audio on both legs. Check [Surge pricing](https://surge.app/pricing) before live tests.
