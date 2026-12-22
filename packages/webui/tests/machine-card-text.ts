import { en, type MachineCardTranslate } from '../src/machine-card-locales.ts'

/** DSH's own translator, reduced to English. */
export const t: MachineCardTranslate = (key, params = {}) =>
  en[key].replace(/\{(\w+)\}/gu, (_match, name: string) => String(params[name]))
