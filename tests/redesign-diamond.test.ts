import { checkRedesigns, madeUp } from './redesigns'

checkRedesigns('overpass with ramps', () => madeUp('diamond'), ['timing', 'round1', 'round2', 'ddi', 'ramps', 'merge'])
