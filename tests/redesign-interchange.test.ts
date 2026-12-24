import { checkRedesigns, real } from './redesigns'

checkRedesigns('Grinnell', () => real('grinnell', 41.6965, -92.73), ['timing', 'round1', 'round2'])
checkRedesigns('Springfield', () => real('springfield', 37.25, -93.3103), ['timing', 'lanes'])
