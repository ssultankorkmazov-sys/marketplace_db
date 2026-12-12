export function canonicalRedirectUrl(location: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'>, canonicalUrl: string | undefined, basePath: string): string | null {
  if (!canonicalUrl?.trim()) return null

  let target: URL
  try {
    target = new URL(canonicalUrl)
  } catch {
    return null
  }
  if (target.protocol !== 'https:' || location.origin === target.origin) return null

  const route = location.pathname.startsWith(basePath)
    ? location.pathname.slice(Math.max(0, basePath.length - 1)) || '/'
    : '/'
  target.pathname = route
  target.search = location.search
  target.hash = location.hash
  return target.toString()
}
