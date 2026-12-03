import assert from 'node:assert/strict';
import {test} from 'node:test';
import React from 'react';
import {Router} from 'wouter';
import {renderToStaticMarkup} from 'react-dom/server';
import { WorkspaceFailure } from '../src/components/workspace-feedback';
test('workspace failures name the failed operation and expose a retry with an account escape route',()=>{
 const html=renderToStaticMarkup(React.createElement(Router,{ssrPath:"/"},React.createElement(WorkspaceFailure,{title:'Provider profile unavailable',error:new Error('Retry this request'),label:'Retry provider profile',retry:()=>{}})));
 assert.match(html,/role="alert"/);assert.match(html,/Provider profile unavailable/);assert.match(html,/Retry provider profile/);assert.match(html,/href="\/account"/);
});
