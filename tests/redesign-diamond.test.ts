import { checkRedesigns, madeUp } from './redesigns'

checkRedesigns('overpass with ramps', () => madeUp('diamond'), ['timing', 'ai', 'round1', 'round2', 'ddi', 'ramps', 'merge'])
