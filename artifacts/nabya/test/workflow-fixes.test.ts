import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updateFirstOffering, isActiveProviderOrder, sparklinePoints } from '../src/lib/workflow-ui';

test('editing the first of three offerings preserves identity, extra fields, and subsequent offerings', () => {
  const offerings = [{id:'one',name:'One',price:10,otc:true}, {id:'two',name:'Two',price:20}, {id:'three',name:'Three',price:30}];
  const result = updateFirstOffering(offerings, {name:'Updated',price:12});
  assert.deepEqual(result, [{id:'one',name:'Updated',price:12,otc:true}, ...offerings.slice(1)]);
  assert.equal(offerings[0].name,'One');
  assert.deepEqual(updateFirstOffering([], {name:'New',price:5}), [{name:'New',price:5}]);
});
test('a Trades job remains active until provider completion', () => {
  for (const status of ['pending','accepted','in_transit']) assert.equal(isActiveProviderOrder(status),true);
  for (const status of ['awaiting_payment','completed','rejected','cancelled']) assert.equal(isActiveProviderOrder(status),false);
});
test('empty, single-period and zero charts never produce invalid SVG coordinates', () => {
  assert.equal(sparklinePoints([]),'');
  for (const values of [[0],[12],[0,0],[1,3,2]]) {
    assert.doesNotMatch(sparklinePoints(values),/NaN|Infinity/);
    assert.ok(sparklinePoints(values).length > 0);
  }
});
