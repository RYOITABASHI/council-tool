export function findClaudeAuthorizationUrl(output) {
  for (const match of output.matchAll(/https:\/\/[^\s"'<>\x1b]+(?=\s|\x1b)/g)) {
    try {
      const url = new URL(match[0]);
      if (['https://claude.ai', 'https://console.anthropic.com', 'https://platform.claude.com'].includes(url.origin) &&
          !/^https:\/\/[^/?#]*@/.test(match[0]) &&
          !url.username && !url.password && url.pathname === '/oauth/authorize') {
        return url.href;
      }
    } catch { /* Ignore non-URL output. */ }
  }
}
