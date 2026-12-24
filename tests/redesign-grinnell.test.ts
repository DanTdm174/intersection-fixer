import { checkRedesigns, real } from './redesigns'

checkRedesigns('Grinnell', () => real('grinnell', 41.6965, -92.73), ['timing', 'round1', 'round2', 'ddi', 'meter', 'merge'])
