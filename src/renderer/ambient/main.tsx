import ReactDOM from 'react-dom/client'
import '../fonts.css'
import '../styles.css'
import { AmbientWidget } from './AmbientWidget'

const el = document.getElementById('root')
if (el) ReactDOM.createRoot(el).render(<AmbientWidget />)
