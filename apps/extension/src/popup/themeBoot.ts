/**
 * theme.js: a classic script in popup.html's <head>, run before the stylesheet paints anything (MV3 allows no inline
 * scripts). Sets <html data-theme> from the cached choice; see theme.ts.
 */
import { bootTheme } from './theme'

bootTheme()
