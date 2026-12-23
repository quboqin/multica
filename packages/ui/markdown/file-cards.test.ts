// @vitest-environment node
import { expect, it } from 'vitest'
import { preprocessFileCards } from './file-cards'

it('allows only a standalone explicit indented card outside documents', () => {
  const card = '!file[photo.png](/uploads/photo.png)'
  const line = '    ' + card
  const html = '<div data-type="fileCard" data-href="/uploads/photo.png" data-filename="photo.png"></div>'
  for (const target of ['editor', 'markdown'] as const) {
    const convert = (body: string) => preprocessFileCards(body, '', target, { allowIndentedCards: true })
    expect(convert(line)).toBe(html)
    expect(convert(line + '\n**Tail**')).toBe(html + '\n\n**Tail**')
    expect(convert('\t' + card + '\r\n\r\nTail')).toBe(html + '\r\n\r\nTail')
    expect(preprocessFileCards(line, '', target)).toBe(line)
    for (const body of [
      line + '\n    more', '- Item\n\n  ' + line, '> ' + line,
      '~~~text\n' + line + '\n~~~', '$$\n\n' + line + '\n\n$$',
      '    !file[bad](javascript:bad)', '    ![image](/uploads/photo.png)',
    ]) expect(convert(body)).toBe(body)
  }
})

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
