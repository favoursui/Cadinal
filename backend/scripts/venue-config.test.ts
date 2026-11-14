import test from 'node:test';
import assert from 'node:assert/strict';
import { configuredVenues } from '../apps/api/src/config/venues.js';
import { CADINAL_VENUE } from '../apps/api/src/adapters/cadinal-registry.js';
import { QWAP_VENUE } from '../apps/api/src/adapters/venue.js';
import { QwapQuotes } from '../apps/api/src/adapters/qwap.js';
import type { QwapReader } from '../apps/api/src/adapters/qwap.js';
test('venues are opt-in, independent and reject invalid flags', () => {
 assert.deepEqual(configuredVenues({}), []);
 assert.deepEqual(configuredVenues({CADINAL_QUOTES_ENABLED:'true'}), [CADINAL_VENUE]);
 assert.deepEqual(configuredVenues({QWAP_QUOTES_ENABLED:'true'}), [QWAP_VENUE]);
 assert.deepEqual(configuredVenues({CADINAL_QUOTES_ENABLED:'true',QWAP_QUOTES_ENABLED:'true'}), [QWAP_VENUE,CADINAL_VENUE]);
 for(const key of ['QWAP_QUOTES_ENABLED','CADINAL_QUOTES_ENABLED']) for(const value of ['1','TRUE','']) assert.throws(()=>configuredVenues({[key]:value}));
});
test('public Cadinal adapter uses its own router, factory and wrapped getter',()=>{
 const adapter=new QwapQuotes({} as QwapReader,Date.now,CADINAL_VENUE);
 assert.equal(adapter.venueId,'cadinal');assert.equal(CADINAL_VENUE.wrappedGetter,'WETH');
 assert.notEqual(CADINAL_VENUE.router,QWAP_VENUE.router);assert.notEqual(CADINAL_VENUE.factory,QWAP_VENUE.factory);
 assert.equal(CADINAL_VENUE.tokens[0]?.symbol,'WQMS');
});
