/** Node's `os`, as much of it as the backend reads. */
import { runtime } from '../runtime'

export const homedir = (): string => runtime().homeDir
export const tmpdir = (): string => runtime().tempDir
export const platform = (): string => runtime().platform
export const EOL = globalThis.process?.platform === 'win32' ? '\r\n' : '\n'

export default { homedir, tmpdir, platform, EOL }
