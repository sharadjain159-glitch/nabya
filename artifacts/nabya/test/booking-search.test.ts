import assert from 'node:assert/strict';
import {test} from 'node:test';
import {matchesBookingSearch} from '../src/lib/booking-search';
test('booking search matches reference, provider, items and ride addresses without changing the source',()=>{
 const order={id:'NBY-AB12',providerName:'Harbour Kitchen',items:[{name:'Garden salad'}]};
 assert.equal(matchesBookingSearch(order,'  ab12 SALAD '),true);
 assert.equal(matchesBookingSearch(order,'harbour unknown'),false);
 assert.equal(matchesBookingSearch({id:'ride-1',pickup:'George Street',destination:'Central Station'},'central george'),true);
 assert.equal(matchesBookingSearch(order,''),true);
 assert.equal(order.items[0].name,'Garden salad');
});
