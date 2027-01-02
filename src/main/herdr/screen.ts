const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;:]*m`, 'g')

// Parse the completed TUI frame only. User input echoes contain quoted tokens.
export function extractReply(screen: string, marker: string): string {
  if (!/^ORCA_[a-f0-9]{32}$/.test(marker)) {
    throw new Error('Invalid native turn marker')
  }
  const lines = screen.replace(ANSI_SGR, '').split(/\r?\n/)
  const start = new RegExp(`^\\s*(?:[•✦●◆▸]\\s*)?${marker}(?:[ \\t]|$)`, 'u')
  const first = lines.findIndex((line) => start.test(line))
  if (first === -1 || lines.findLastIndex((line) => start.test(line)) !== first) {
    throw new Error('Missing or duplicate native answer')
  }
  const body = [lines[first].replace(start, ''), ...lines.slice(first + 1)].join('\n')
  const close = new RegExp(`(?:^|\\s)END_${marker}[ \\t]*$`, 'gm')
  const match = close.exec(body)
  const answer = match ? body.slice(0, match.index).trim() : ''
  if (!answer || close.test(body)) {
    throw new Error('Incomplete or ambiguous native answer')
  }
  return answer
}
