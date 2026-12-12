import { describe, expect, it } from 'vitest'
import { canonicalRedirectUrl } from '../src/canonicalRedirect'

describe('canonical app redirect', () => {
  it('moves GitHub Pages paths, queries, and fragments to the same-site app', () => {
    expect(canonicalRedirectUrl(
      { origin: 'https://ssultankorkmazov-sys.github.io', pathname: '/marketplace_db/admin/orders', search: '?page=2', hash: '#recent' },
      'https://marketkz-api.onrender.com',
      '/marketplace_db/',
    )).toBe('https://marketkz-api.onrender.com/admin/orders?page=2#recent')
  })

  it('does not redirect when canonical hosting is absent or already active', () => {
    const location = { origin: 'https://marketkz-api.onrender.com', pathname: '/profile', search: '', hash: '' }
    expect(canonicalRedirectUrl(location, undefined, '/')).toBeNull()
    expect(canonicalRedirectUrl(location, 'https://marketkz-api.onrender.com', '/')).toBeNull()
  })

  it('rejects non-HTTPS canonical destinations', () => {
    expect(canonicalRedirectUrl(
      { origin: 'https://ssultankorkmazov-sys.github.io', pathname: '/marketplace_db/', search: '', hash: '' },
      'http://marketkz-api.onrender.com',
      '/marketplace_db/',
    )).toBeNull()
  })
})
