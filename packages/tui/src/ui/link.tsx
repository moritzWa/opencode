import type { JSX } from "solid-js"
import type { CliRenderer, MouseEvent, RGBA } from "@opentui/core"
import { existsSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { openPath, openUrl } from "@opencode/util/open"

export interface LinkProps {
  href: string
  children?: JSX.Element | string
  fg?: RGBA
  bg?: RGBA
  width?: number | "auto" | `${number}%`
  wrapMode?: "word" | "none"
}

/**
 * Link component that renders clickable hyperlinks.
 * Clicking anywhere on the link text opens the URL in the default browser.
 */
export function Link(props: LinkProps) {
  const displayText = props.children ?? props.href

  return (
    <text
      fg={props.fg}
      bg={props.bg}
      width={props.width}
      wrapMode={props.wrapMode}
      onMouseUp={() => {
        openUrl(props.href).catch(() => {})
      }}
    >
      <a href={props.href}>{displayText}</a>
    </text>
  )
}

/**
 * Returns the hyperlink under a plain left click. opentui marks the release that ends a selection gesture with
 * `isDragging`, and a fresh "cell" selection means the pointer never moved; other releases, such as the end of a drag
 * that started outside text, are not clicks. Each rendered cell stores its full URL, so a click on any row of a wrapped
 * link resolves the whole link. Modified clicks are left to the terminal's own hyperlink handling.
 */
export function clickedLink(renderer: CliRenderer, event: MouseEvent) {
  if (!plainClick(renderer, event)) return
  return renderer.getLinkAt(event.x, event.y) ?? undefined
}

/**
 * Returns the existing local file or directory written as plain text under a plain left click, such as
 * `~/Desktop/report.xlsx` or `/Users/me/My\ Files/a.png`. Text that does not name something on disk is not a link.
 */
export function clickedPath(renderer: CliRenderer, event: MouseEvent, directory: string) {
  if (!plainClick(renderer, event) || event.x < 0 || event.y < 0) return
  const screen = screenWords(renderer, event)
  if (!screen) return
  const { words, inside, after, gap } = screen
  if (inside < 0 && !gap) return
  const from = inside >= 0 ? inside : after - 1
  const to = inside >= 0 ? inside : after
  const matches = words.flatMap((first, at) => {
    if (at > from || !/^[`"'(\[<]*(?:(?:~|\.{0,2})?\/|[a-z]:[\\/]|\\\\)/i.test(first.text)) return []
    // Unescaped spaces are common in pasted paths, so try each longer run of words and keep the longest match. Across a
    // wrap the separating space is dropped, while a word wrapped mid-token has none.
    let runs = [first.text]
    return words.slice(at, at + 8).flatMap((word, offset) => {
      if (offset > 0) {
        const wrapped = words[at + offset - 1].row !== word.row
        runs = runs.flatMap((run) => (wrapped ? [" ", ""] : [" "]).map((join) => run + join + word.text))
      }
      return at + offset >= to ? runs : []
    })
  })
  return matches
    .flatMap((text) => {
      const found = existingPath(text, directory)
      return found ? [{ found, length: text.length }] : []
    })
    .toSorted((a, b) => b.length - a.length)[0]?.found
}

/**
 * Returns the web address written as plain text under a plain left click: `https://...` or an address without a scheme
 * such as `www.arca.inc/tools` or `arca.inc/blog/post`, including one that wraps across rows. Scheme-less addresses are
 * returned as `https://` URLs.
 */
export function clickedUrl(renderer: CliRenderer, event: MouseEvent) {
  if (!plainClick(renderer, event) || event.x < 0 || event.y < 0) return
  const screen = screenWords(renderer, event)
  if (!screen || screen.inside < 0) return
  const { words, inside } = screen
  const width = Math.max(...words.map((word) => word.end))
  // A soft wrap continues an address when the word ends its row at a break point or the last column, and the next
  // word is the first on the row below.
  const wraps = (at: number) => {
    const word = words[at]
    const next = words[at + 1]
    if (!next || next.row !== word.row + 1) return false
    if (words.some((other) => other.row === word.row && other.start > word.start)) return false
    if (words.some((other) => other.row === next.row && other.start < next.start)) return false
    return /[-/]$/.test(word.text) || word.end >= width
  }
  for (let at = inside; at >= 0; at--) {
    if (at < inside && !wraps(at)) return
    if (!URL_START.test(words[at].text)) continue
    let end = inside
    while (wraps(end)) end++
    const text = words
      .slice(at, end + 1)
      .map((word) => word.text)
      .join("")
      .replace(/^[`"'(\[<]+/, "")
      .replace(/[`"')\]>.,;:!?]+$/, "")
    const href = /^https?:\/\//i.test(text) ? text : `https://${text}`
    return URL.canParse(href) && new URL(href).hostname.includes(".") ? href : undefined
  }
}

export function openLink(target: string, directory: string) {
  if (/^https?:\/\//i.test(target)) return openUrl(target)
  const found = existingPath(target, directory)
  if (!found) return Promise.reject(new Error(`No such file or directory: ${target}`))
  return openLocalPath(found)
}

export function openLocalPath(target: string) {
  const info = statSync(target)
  // `open` runs applications, scripts and unix executables rather than showing them.
  const extension = path.extname(target).slice(1).toLowerCase()
  if (OPENS_AS_PROGRAM.has(extension) || (!extension && info.isFile() && info.mode & 0o111))
    return Promise.reject(new Error(`Not opening a program from a link: ${target}`))
  return openPath(target)
}

const OPENS_AS_PROGRAM = new Set([
  "app",
  "command",
  "tool",
  "terminal",
  "workflow",
  "action",
  "scpt",
  "scptd",
  "pkg",
  "mpkg",
  "dmg",
  "sh",
  "zsh",
  "bash",
  "csh",
  "ps1",
  "bat",
  "cmd",
  "exe",
  "msi",
  "jar",
  "vbs",
  "prefpane",
  "saver",
])

const URL_START =
  /^[`"'(\[<]*(?:https?:\/\/|www\.|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|inc|ai|dev|app|co|edu|gov|me|so|xyz|sh)\/)/i

// The buffer does not say which rows are soft-wrapped, so words from the rows around the click are candidates for
// continuing a link. Border glyphs from message gutters are not part of any link.
function screenWords(renderer: CliRenderer, event: MouseEvent) {
  const rows = new TextDecoder().decode(renderer.currentRenderBuffer.getRealCharBytes(true)).split("\n")
  const row = rows[event.y]
  if (!row) return
  let column = 0
  let index = 0
  for (const char of row) {
    column += Bun.stringWidth(char)
    if (column > event.x) break
    index += char.length
  }
  const words = rows.flatMap((text, at) =>
    Math.abs(at - event.y) > 7
      ? []
      : // A trailing Windows separator must not escape padding added by the render buffer.
        [...text.trimEnd().matchAll(/(?:\\.|\S)+/g)]
          .filter((match) => !/^[\u2500-\u257f]+$/.test(match[0]))
          .map((match) => ({ row: at, start: match.index, end: match.index + match[0].length, text: match[0] })),
  )
  const inside = words.findIndex((word) => word.row === event.y && word.start <= index && index < word.end)
  const after = words.findIndex((word) => word.row === event.y && word.start > index)
  const gap = inside < 0 && after > 0 && words[after - 1].row === event.y
  return { words, inside, after, gap }
}

/** The http(s) URLs in plain text, split like the web app's linked text. */
export function urlRanges(text: string) {
  return Array.from(text.matchAll(/https?:\/\/[^\s<>"'`]+/g)).flatMap((match) => {
    // Sentence punctuation and closing brackets after a URL are almost never part of it.
    const href = match[0].replace(/[),.;:!?\]]+$/, "")
    if (!URL.canParse(href)) return []
    return [{ start: match.index, end: match.index + href.length, href }]
  })
}

export function plainClick(renderer: CliRenderer, event: MouseEvent) {
  if (!event.isDragging || event.modifiers.ctrl || event.modifiers.alt || event.modifiers.shift) return false
  const selection = renderer.getSelection()
  return !!selection?.isStart && selection.behavior === "cell"
}

function existingPath(text: string, directory: string) {
  const unquoted = text.replace(/^[`"'(\[<]+/, "").replace(/[`"')\]>.,;:!?]+$/, "")
  // Backslashes in drive/UNC paths are separators, not POSIX shell escapes.
  const cleaned = /^(?:[a-z]:[\\/]|\\\\)/i.test(unquoted)
    ? unquoted.replace(/\\ /g, " ")
    : unquoted.replace(/\\(.)/g, "$1")
  const value = cleaned.startsWith("file://") && URL.canParse(cleaned) ? fileURLToPath(cleaned) : cleaned
  if (!value) return
  const candidates = path.isAbsolute(value)
    ? [value]
    : value === "~" || value.startsWith("~/")
      ? [path.join(os.homedir(), value.slice(1))]
      : [path.resolve(directory, value), path.resolve(os.homedir(), value)]
  return candidates.find((candidate) => existsSync(candidate))
}
