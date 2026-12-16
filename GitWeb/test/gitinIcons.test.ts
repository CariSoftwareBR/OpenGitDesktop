import { describe, expect, it } from 'vitest'
import { gitinIconUrl, splitIcons } from '../src/renderer/src/lib/gitinIcons'
import { GITIN_ICON_CODES } from '../src/shared/gitinIcons'

describe('Gitin icons in replies', () => {
  it('turns icon codes and known emojis into icons, in place', () => {
    expect(splitIcons('Tá no escuro agora! :moon: Quer trocar?')).toEqual(['Tá no escuro agora! ', { icon: 'moon', text: ':moon:' }, ' Quer trocar?'])
    expect(splitIcons('Pronto 🎉')).toEqual(['Pronto ', { icon: 'party', text: '🎉' }])
    expect(splitIcons('Cuidado ⚠️ aqui')).toEqual(['Cuidado ', { icon: 'warning', text: '⚠️' }, ' aqui'])
    // The skin tone goes with the icon, not after it as a loose swatch.
    expect(splitIcons('Boa 👍🏽 ok')).toEqual(['Boa ', { icon: 'thumbs-up', text: '👍🏽' }, ' ok'])
  })

  it('leaves unknown codes, unknown emojis and times alone', () => {
    expect(splitIcons('às 10:30: pronto :nope: 🦄')).toEqual(['às 10:30: pronto :nope: 🦄'])
    // A code glued to other colons is a path or a namespace, not an icon.
    expect(splitIcons('use std::x::y e foo::check::bar')).toEqual(['use std::x::y e foo::check::bar'])
  })

  it('has an image for every code', () => {
    for (const code of GITIN_ICON_CODES) expect(gitinIconUrl(code), code).toBeTruthy()
  })
})
