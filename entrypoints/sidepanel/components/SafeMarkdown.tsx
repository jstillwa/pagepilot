import type { ComponentChildren } from 'preact';
import { useMemo } from 'preact/hooks';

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
  /!\[(?<imgAlt>[^\]]*)\]\((?<imgUrl>[^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|\[(?<linkText>[^\]]+)\]\((?<linkUrl>[^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|`(?<code>[^`]+)`|\*\*(?<bold>[^*]+)\*\*|\*(?<italic>[^*]+)\*/g;

const HEADING_LINE_RE = /^(#{1,3})\s+(.*)$/;
const UL_LINE_RE = /^\s*[-*]\s+/;
const OL_LINE_RE = /^\s*\d+\.\s+/;

function renderInlineMarkdown(
  text: string,
  keyPrefix: string,
): ComponentChildren[] {
  const nodes: ComponentChildren[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > lastIndex) {
      nodes.push(text.slice(lastIndex, matchIndex));
    }

    const key = `${keyPrefix}-${tokenIndex++}`;
    const groups = match.groups;

    if (groups?.imgUrl !== undefined) {
      const altText = groups.imgAlt ?? '';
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
    } else if (groups?.linkText !== undefined && groups.linkUrl !== undefined) {
      const safeUrl = parseSafeHttpUrl(groups.linkUrl);
      if (safeUrl) {
        nodes.push(
          <a
            key={key}
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="safe-link"
          >
            {groups.linkText}
          </a>,
        );
      } else {
        nodes.push(
          <span key={key} className="blocked-link" data-blocked-link="true">
            {groups.linkText} ({groups.linkUrl})
          </span>,
        );
      }
    } else if (groups?.code !== undefined) {
      nodes.push(
        <code key={key} className="inline-code">
          {groups.code}
        </code>,
      );
    } else if (groups?.bold !== undefined) {
      nodes.push(<strong key={key}>{groups.bold}</strong>);
    } else if (groups?.italic !== undefined) {
      nodes.push(<em key={key}>{groups.italic}</em>);
    }

    lastIndex = matchIndex + match[0].length;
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
  const blocks = useMemo(() => {
    if (!text) {
      return null;
    }

    const lines = text.split(/\r?\n/);
    const renderedBlocks: ComponentChildren[] = [];
    let i = 0;
    let blockKey = 0;

    while (i < lines.length) {
      const startIndex = i;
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
        renderedBlocks.push(
          <pre key={`code-${blockKey++}`} className="code-block">
            {lang ? <div className="code-lang">{lang}</div> : null}
            <code>{codeLines.join('\n')}</code>
          </pre>,
        );
        continue;
      }

      const headingMatch = HEADING_LINE_RE.exec(line);
      if (headingMatch?.[1] && headingMatch[2] !== undefined) {
        const level = headingMatch[1].length;
        const Tag = `h${level + 2}` as 'h3' | 'h4' | 'h5';
        const key = `h-${blockKey++}`;
        renderedBlocks.push(
          <Tag key={key} className={`md-h${level}`}>
            {renderInlineMarkdown(headingMatch[2], key)}
          </Tag>,
        );
        i += 1;
        continue;
      }

      const listSpec = UL_LINE_RE.test(line)
        ? { tag: 'ul' as const, pattern: UL_LINE_RE }
        : OL_LINE_RE.test(line)
          ? { tag: 'ol' as const, pattern: OL_LINE_RE }
          : null;
      if (listSpec) {
        const ListTag = listSpec.tag;
        const items: ComponentChildren[] = [];
        const listKey = `${listSpec.tag}-${blockKey++}`;
        while (i < lines.length && listSpec.pattern.test(lines[i] ?? '')) {
          const itemText = (lines[i] ?? '').replace(listSpec.pattern, '');
          const itemKey = `${listKey}-${items.length}`;
          items.push(
            <li key={itemKey}>{renderInlineMarkdown(itemText, itemKey)}</li>,
          );
          i += 1;
        }
        renderedBlocks.push(
          <ListTag key={listKey} className="md-list">
            {items}
          </ListTag>,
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
        !HEADING_LINE_RE.test(lines[i] ?? '') &&
        !UL_LINE_RE.test(lines[i] ?? '') &&
        !OL_LINE_RE.test(lines[i] ?? '')
      ) {
        paraLines.push(lines[i] ?? '');
        i += 1;
      }

      if (i === startIndex) {
        paraLines.push(line);
        i += 1;
      }

      const pKey = `p-${blockKey++}`;
      renderedBlocks.push(
        <p key={pKey} className="md-paragraph">
          {renderInlineMarkdown(paraLines.join('\n'), pKey)}
        </p>,
      );
    }

    return renderedBlocks;
  }, [text]);

  if (!blocks) {
    return null;
  }

  return <div className="safe-markdown">{blocks}</div>;
}
