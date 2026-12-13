// @vitest-environment node
import { expect, it } from 'vitest'
import { preprocessFileCards } from './file-cards'

it('keeps legacy CDN links in code literal and closes the real card before prose', () => {
  const link = '[report.txt](https://cdn.example.org/report.txt)'
  const code = ['~~~txt', link, '~~~', '', '    ' + link, '', '`open', link, 'close`'].join('\n')
  const result = preprocessFileCards(code + '\n\n' + link + '\n**Tail**', 'cdn.example.org')
  expect(result).toBe(code + '\n\n<div data-type="fileCard" data-href="https://cdn.example.org/report.txt" data-filename="report.txt"></div>\n\n**Tail**')
})

it('keeps cards within their quote and leaves inline, escaped and disallowed links alone', () => {
  const card = '!file[name](/uploads/file.txt)'
  const literal = [card + ' text', 'x' + card, '\\' + card, '!file[other](/api/private)'].join('\r\n')
  const input = literal + '\r\n\r\n> Text\r\n> ' + card + '\r\n> **Tail**'
  expect(preprocessFileCards(input, '')).toBe(
    literal + '\r\n\r\n> Text\r\n> <div data-type="fileCard" data-href="/uploads/file.txt" data-filename="name"></div>\r\n>\r\n> **Tail**',
  )
})
