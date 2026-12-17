import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/geist';
import './status-page.css';
import { ArcProvider } from '@local-bi/ui-kit/arc/lib/arc-provider.tsx';
import { TimezoneProvider } from '@local-bi/ui-kit/arc/localized-timestamp';
import { StatusPageApp } from './StatusPageApp.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ArcProvider>
      <TimezoneProvider>
        <StatusPageApp />
      </TimezoneProvider>
    </ArcProvider>
  </StrictMode>,
);
