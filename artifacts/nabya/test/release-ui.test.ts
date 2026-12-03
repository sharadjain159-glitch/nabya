import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
const source=(file:string)=>readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
test('onboarding contains no seeded ownership claims or development connections',()=>{
 for(const file of ['pages/provider.tsx','pages/driver.tsx'])assert.doesNotMatch(source(file),/useClaim(?:Provider|Driver)Account|Connect a seeded|Development\/testing only|Connect development courier/);
});
test('neither runtime offers a role override and pharmacy has no preview entry point',()=>{
 for(const file of ['lib/runtime-shell.development.tsx','lib/runtime-shell.production.tsx'])assert.doesNotMatch(source(file),/localStorage|Local preview role/);
 assert.doesNotMatch(source('pages/pharmacy.tsx'),/SyntheticPrescriptionRequestPreview/);
});
