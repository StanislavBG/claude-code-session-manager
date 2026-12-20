import ReactDOM from 'react-dom/client'
import '../fonts.css'
import '../styles.css'

// Placeholder Ambient Agent widget; the real UI lands in PRD ambient-widget-ui.
function AmbientWidget() {
  return <div data-testid="ambient-widget-root" className="h-screen w-screen p-3 text-sm">Ambient Agent</div>
}

const el = document.getElementById('root')
if (el) ReactDOM.createRoot(el).render(<AmbientWidget />)
