import { describe, expect, it } from 'vitest'
import { detectLocale, pluralize, translate, translations, type Locale } from './i18n'

const keys = (locale: Locale) => Object.keys(translations[locale]).sort()
const dict = (locale: Locale) => translations[locale] as Record<string, string>
const vars = (text: string) => Array.from(new Set(text.match(/\{\w+\}/g) ?? [])).sort()

describe.each(['ar', 'en'] as const)('parité français / %s', (locale) => {
  it('a exactement les mêmes clés', () => {
    expect(keys(locale)).toEqual(keys('fr'))
  })

  it('garde les mêmes variables « {…} »', () => {
    // Les formes « un » et « deux » peuvent écrire le nombre en toutes lettres.
    const differing = keys('fr')
      .filter((key) => !/_(zero|one|two)$/.test(key))
      .filter((key) => vars(dict(locale)[key] ?? '').join() !== vars(dict('fr')[key]).join())
    expect(differing).toEqual([])
  })

  it('ne laisse vide aucun texte rempli en français', () => {
    const empty = keys('fr').filter((key) => dict('fr')[key].trim() && !dict(locale)[key]?.trim())
    expect(empty).toEqual([])
  })
})

describe('detectLocale', () => {
  it.each([
    [['ar-DZ', 'fr'], 'ar'],
    [['kab', 'en-US', 'fr'], 'en'],
    [['de'], 'fr'],
    [[], 'fr'],
    [undefined, 'fr'],
  ])('%j → %s', (languages, expected) => {
    expect(detectLocale(languages)).toBe(expected)
  })
})

describe('translate et pluralize', () => {
  it('remplace toutes les variables', () => {
    expect(translate('fr', 'itin_departAt', { time: '08:30' })).toBe('Départ 08:30')
  })

  it('accorde les arrêts restants en arabe', () => {
    expect(pluralize('ar', 'nav_stops', 1)).toBe('محطة واحدة')
    expect(pluralize('ar', 'nav_stops', 2)).toBe('محطتان')
    expect(pluralize('ar', 'nav_stops', 3)).toBe('3 محطات')
    expect(pluralize('ar', 'nav_stops', 11)).toBe('11 محطة')
  })
})
