import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MantineProvider, createTheme } from '@mantine/core';
import '@mantine/core/styles.css';
import { App } from './App.js';

/**
 * Warm and plain on purpose: this is for a farmer holding a cheap phone in
 * sunlight, not a dashboard. Large base type, generous line height, an earthy
 * accent rather than the default indigo.
 */
const theme = createTheme({
  primaryColor: 'bolnet',
  colors: {
    bolnet: [
      '#fff6e6',
      '#ffecd1',
      '#fbd7a5',
      '#f8c175',
      '#f5ae4d',
      '#f4a234',
      '#f39c26',
      '#d9881a',
      '#c17814',
      '#a86508',
    ],
  },
  fontFamily:
    'system-ui, -apple-system, "Noto Sans Devanagari", "Nirmala UI", Segoe UI, Roboto, sans-serif',
  fontSizes: { sm: '1rem', md: '1.125rem', lg: '1.375rem' },
  lineHeights: { md: '1.65' },
});

const root = document.getElementById('root');
if (!root) {
  throw new Error('Root element not found');
}

createRoot(root).render(
  <StrictMode>
    <MantineProvider theme={theme} defaultColorScheme="light">
      <App />
    </MantineProvider>
  </StrictMode>,
);
