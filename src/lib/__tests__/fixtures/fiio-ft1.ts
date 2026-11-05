/**
 * Excerpts of https://www.fiio.com/ft1 as `htmlToText` returned it (fetched
 * 2026-11-04), trimmed to the parts that matter: the site-wide product menu
 * (which names sibling models such as "FT1 PRO" on every page), the marketing
 * copy, and the spec block. The live final review used this page.
 */
export const FT1_URL = 'https://www.fiio.com/ft1'

export const FT1_TEXT = [
  'FIIO Closed-Back Headphones .-FT1 English Check Authenticity About FIIO Support All products Headphones',
  'FD15 FD7 FD3/FD3 Pro JD7 FD1 JD1 FH5s/FH5s Pro JH3 JH5 JT9 JT7 FT13 FT15 FT7 FT5 FT1 FT1 PRO JT1 FG3 Dynamic Driver IEMs',
  '32Ω high-sensitivity design The FIIO FT1 aims to provide users with a high-quality HiFi experience across various usage scenarios.',
  'To achieve this, the FT1 features a low impedance design of 32Ω and boasts acoustic sensitivity metrics of',
  '113dB/Vrms@1kHz (equivalent to 98dB/mW@1kHz). This significantly reduces the demand for driving power.',
  '-26dB sound insulation Closed-back design',
  'Basic specifications Headphone type: Closed-back dynamic headphones Frequency response: 10Hz-40kHz',
  'Driver: 60mm dynamic Impedance: 32Ω Sensitivity: 98dB/mW@1kHz 113dB/Vrms@1kHz',
  'Cable material: Silver-plated oxygen-free copper Weight: 340g (excluding cable)',
].join(' ')

/**
 * Synthetic sibling page (not fetched): the same site menu names "FT1", so the
 * model check passes, but the specs belong to the FT1 PRO.
 */
export const FT1_PRO_URL = 'https://www.fiio.com/ft1pro'

export const FT1_PRO_TEXT = [
  'FIIO Closed-Back Headphones .-FT1 PRO All products Headphones',
  'JT9 JT7 FT13 FT15 FT7 FT5 FT1 FT1 PRO JT1 FG3 Dynamic Driver IEMs',
  'Basic specifications Headphone type: Open-back planar headphones Driver: planar',
  'Impedance: 64Ω Sensitivity: 95dB/mW@1kHz 104dB/Vrms@1kHz',
].join(' ')
