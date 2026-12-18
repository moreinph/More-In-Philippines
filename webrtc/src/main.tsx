import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/cormorant-garamond/400.css'
import '@fontsource/cormorant-garamond/500.css'
import '@fontsource/cormorant-garamond/600.css'
import '@fontsource/libre-franklin/300.css'
import '@fontsource/libre-franklin/400.css'
import '@fontsource/libre-franklin/600.css'
import '@fontsource/dm-mono/400.css'
import '@fontsource/dm-mono/500.css'
import './index.css'
import Routes from './components/Routes/Routes.tsx'
import { AlertProvider } from './components/Utils/AlertContext.tsx'
import ErrorBoundary from './components/ErrorHandling/ErrorBoundary.tsx'
import ServerUnavailable from './components/Misc/ServerUnavailable.tsx'
import ModeAwareTheme from './components/Routes/ModeAwareTheme.tsx'
import GuidedTour from './components/Tour/GuidedTour.tsx'
import MlsPresence from './components/Chat/MlsPresence.tsx'
import RealtimeConnection from './components/Utils/realtime/RealtimeConnection.tsx'
import { installGlobalErrorListeners } from './components/ErrorHandling/clientLogBuffer.ts'
import { loadDefaultRelays } from './components/Utils/defaultRelays.ts'
import { useNostrState } from './components/States/NostrStates.tsx'
import RootThemeProvider from './components/Routes/RootThemeProvider.tsx'
import { installMilBridgeListener } from './components/Auth/milBridge.ts'
import { captureOrgHeaderChoice } from './components/Routes/embedChrome.ts'
import { startTokenRenewal } from './components/Utils/tokenRenewal.ts'

installGlobalErrorListeners()
void loadDefaultRelays().then((list) => {
  // A user who never saved relays follows the server's list; setState skips persisting it.
  if (list && !localStorage.getItem('relays')) useNostrState.setState({ relays: [...list] })
})
// A no-op unless this app is embedded in a frame, as it is in Vision
// Drafter's in-app browser. See milBridge.ts.
installMilBridgeListener()
captureOrgHeaderChoice()
startTokenRenewal()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootThemeProvider>
      <AlertProvider>
        <ErrorBoundary>
          <Routes />
          <ModeAwareTheme>
            <ServerUnavailable />
            <GuidedTour />
          </ModeAwareTheme>
          <MlsPresence />
          <RealtimeConnection />
        </ErrorBoundary>
      </AlertProvider>
    </RootThemeProvider>
  </StrictMode>,
)
