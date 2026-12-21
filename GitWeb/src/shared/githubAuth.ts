import type { DeviceFlowPollResult } from './generated/DeviceFlowPollResult'

// What the renderer is allowed to know about an in-flight device flow: enough
// to show the code and the link, and an opaque id to poll/cancel with. The
// device_code itself stays in the main process — it is the credential that
// redeems the access token, so handing it to the renderer would let renderer
// code drive its own redemption.
//
// No accessToken in DeviceFlowPollResult by design — on success main has already stored the token
// and the renderer receives only the resulting identity.

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { DeviceFlowPollResult } from './generated/DeviceFlowPollResult'
export type { DeviceFlowStart } from './generated/DeviceFlowStart'
export type { OAuthAppInfo } from './generated/OAuthAppInfo'

export type DeviceFlowPollStatus = DeviceFlowPollResult['status']
