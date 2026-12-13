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

it('leaves standalone storage links alone when projecting explicit cards only', () => {
  const link = '[ordinary](https://example.s3.amazonaws.com/readme.txt)'
  const source = link + '\n\n!file[report.txt](/uploads/report.txt)'
  const result = preprocessFileCards(source, null, 'editor')
  expect(result).toContain(link)
  expect(result.match(/data-type="fileCard"/g)).toHaveLength(1)
  expect(result).toContain('data-filename="report.txt"')
})
