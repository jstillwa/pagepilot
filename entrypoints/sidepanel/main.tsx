import { render } from 'preact';

export function SidePanelApp() {
  return (
    <main>
      <h1>BYOK Browser Agent (Alpha)</h1>
      <p>Side panel scaffold ready.</p>
    </main>
  );
}

const root = document.getElementById('app');
if (root) {
  render(<SidePanelApp />, root);
}
