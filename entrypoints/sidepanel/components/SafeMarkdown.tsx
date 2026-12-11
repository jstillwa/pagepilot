import type { ComponentChildren } from 'preact';

function parseSafeHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

const INLINE_TOKEN_RE =
  /(!\[([^\]]*)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|\[([^\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*)/g;

function renderInlineMarkdown(
  text: string,
  keyPrefix: string,
): ComponentChildren[] {
  const nodes: ComponentChildren[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_TOKEN_RE.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${tokenIndex++}`;

    if (match[1]?.startsWith('![')) {
      const altText = match[2] ?? '';
      nodes.push(
        <span
          key={key}
          className="blocked-image"
          data-blocked-image="true"
          title="Remote images are blocked in the transcript to prevent data exfiltration."
        >
          [Remote image blocked{altText ? `: ${altText}` : ''}]
        </span>,
      );
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4];
      const rawUrl = match[5];
      const safeUrl = parseSafeHttpUrl(rawUrl);
      if (safeUrl) {
        nodes.push(
          <a
            key={key}
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="safe-link"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(
          <span key={key} className="blocked-link" data-blocked-link="true">
            {label} ({rawUrl})
          </span>,
        );
      }
    } else if (match[6] !== undefined) {
      nodes.push(
        <code key={key} className="inline-code">
          {match[6]}
        </code>,
      );
    } else if (match[7] !== undefined) {
      nodes.push(<strong key={key}>{match[7]}</strong>);
    } else if (match[8] !== undefined) {
      nodes.push(<em key={key}>{match[8]}</em>);
    }

    lastIndex = match.index + match[0].length;
    match = INLINE_TOKEN_RE.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes.length > 0 ? nodes : [text];
}

export interface SafeMarkdownProps {
  text: string;
}

/**
 * XSS-safe Markdown renderer built exclusively with Preact VNodes.
 * Never uses innerHTML/dangerouslySetInnerHTML and never loads remote images.
 */
export function SafeMarkdown({ text }: SafeMarkdownProps) {
  if (!text) {
    return null;
  }

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ComponentChildren[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (
        i < lines.length &&
        !(lines[i] ?? '').trimStart().startsWith('```')
      ) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push(
        <pre key={`code-${blockKey++}`} className="code-block">
          {lang ? <div className="code-lang">{lang}</div> : null}
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch?.[1] && headingMatch[2] !== undefined) {
      const level = headingMatch[1].length;
      const content = renderInlineMarkdown(headingMatch[2], `h-${blockKey}`);
      const key = `h-${blockKey++}`;
      if (level === 1) {
        blocks.push(
          <h3 key={key} className="md-h1">
            {content}
          </h3>,
        );
      } else if (level === 2) {
        blocks.push(
          <h4 key={key} className="md-h2">
            {content}
          </h4>,
        );
      } else {
        blocks.push(
          <h5 key={key} className="md-h3">
            {content}
          </h5>,
        );
      }
      i += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: ComponentChildren[] = [];
      const listKey = `ul-${blockKey++}`;
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? '')) {
        const itemText = (lines[i] ?? '').replace(/^\s*[-*]\s+/, '');
        items.push(
          <li key={`${listKey}-${items.length}`}>
            {renderInlineMarkdown(itemText, `${listKey}-${items.length}`)}
          </li>,
        );
        i += 1;
      }
      blocks.push(
        <ul key={listKey} className="md-list">
          {items}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: ComponentChildren[] = [];
      const listKey = `ol-${blockKey++}`;
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        const itemText = (lines[i] ?? '').replace(/^\s*\d+\.\s+/, '');
        items.push(
          <li key={`${listKey}-${items.length}`}>
            {renderInlineMarkdown(itemText, `${listKey}-${items.length}`)}
          </li>,
        );
        i += 1;
      }
      blocks.push(
        <ol key={listKey} className="md-list">
          {items}
        </ol>,
      );
      continue;
    }

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !(lines[i] ?? '').trimStart().startsWith('```') &&
      !/^(#{1,3})\s+/.test(lines[i] ?? '') &&
      !/^\s*[-*]\s+/.test(lines[i] ?? '') &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? '')
    ) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }

    const pKey = `p-${blockKey++}`;
    blocks.push(
      <p key={pKey} className="md-paragraph">
        {renderInlineMarkdown(paraLines.join('\n'), pKey)}
      </p>,
    );
  }

  return <div className="safe-markdown">{blocks}</div>;
}
