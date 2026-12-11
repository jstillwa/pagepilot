import { render } from 'preact';
import { App, type AppProps } from './App';
import './styles.css';

export function SidePanelApp(props: AppProps = {}) {
  return <App {...props} />;
}

const root = document.getElementById('app');
if (root) {
  render(<SidePanelApp />, root);
}
