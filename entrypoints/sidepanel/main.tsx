import { render } from 'preact';
import { App } from './App';
import './styles.css';

export { App as SidePanelApp };

const root = document.getElementById('app');
if (root) {
  render(<App />, root);
}
