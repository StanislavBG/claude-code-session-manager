import ReactDOM from 'react-dom/client'
import '../fonts.css'
import '../styles.css'
import './ambient.css'
import { AmbientWidget } from './AmbientWidget'
import { useAmbientTheme } from './useAmbientTheme'

function AmbientRoot() {
  const theme = useAmbientTheme()
  return <div className={theme}><AmbientWidget /></div>
}

const el = document.getElementById('root')
if (el) ReactDOM.createRoot(el).render(<AmbientRoot />)
