import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { listenForInstallPrompt } from './pwa/install'
import { registerServiceWorker } from './pwa/register'
import { returnAfterCheck } from './routes'
import './fonts.css'
import './styles.css'

listenForInstallPrompt()
// Before the app reads the address (the invite, the open task, the section).
returnAfterCheck()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

registerServiceWorker()
