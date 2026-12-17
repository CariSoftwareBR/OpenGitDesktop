/**
 * Node's `path` for the webview build: the OS's flavor, chosen at runtime as
 * Node chooses it, so Windows paths keep their drive letters and backslashes.
 */
import * as posixPath from '@std/path/posix'
import * as windowsPath from '@std/path/windows'

type Flavor = typeof posixPath

function flavor(module: Flavor, sep: string, delimiter: string) {
  return {
    sep,
    delimiter,
    join: module.join,
    resolve: module.resolve,
    relative: module.relative,
    normalize: module.normalize,
    isAbsolute: module.isAbsolute,
    dirname: module.dirname,
    // A root's basename is '' in Node; @std/path returns the separator.
    basename: (path: string, suffix?: string): string => {
      const name = module.basename(path, suffix)
      return /^[\\/]+$/.test(name) ? '' : name
    },
    extname: module.extname,
    toNamespacedPath: module.toNamespacedPath
  }
}

export const posix = flavor(posixPath, '/', ':')
export const win32 = flavor(windowsPath as unknown as Flavor, '\\', ';')

const native = (): typeof posix => (globalThis.process?.platform === 'win32' ? win32 : posix)

export const join = (...parts: string[]): string => native().join(...parts)
export const resolve = (...parts: string[]): string => native().resolve(...parts)
export const relative = (from: string, to: string): string => native().relative(from, to)
export const normalize = (path: string): string => native().normalize(path)
export const isAbsolute = (path: string): boolean => native().isAbsolute(path)
export const dirname = (path: string): string => native().dirname(path)
export const basename = (path: string, suffix?: string): string => native().basename(path, suffix)
export const extname = (path: string): string => native().extname(path)
export const toNamespacedPath = (path: string): string => native().toNamespacedPath(path)
// Read once the runtime is up: these modules load after initRuntime().
export const sep = globalThis.process?.platform === 'win32' ? '\\' : '/'
export const delimiter = globalThis.process?.platform === 'win32' ? ';' : ':'

export default { posix, win32, join, resolve, relative, normalize, isAbsolute, dirname, basename, extname, toNamespacedPath, sep, delimiter }
