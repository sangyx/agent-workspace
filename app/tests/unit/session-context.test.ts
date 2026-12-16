import { expect, it } from 'vitest';
import { contextChange, contextEstimate, type ContextSection } from '../../src/main/session-context';

const rules: ContextSection = {key:'Rules', group:'rules', text:'Always check approvals'};
const approvals: ContextSection = {key:'Approvals', group:'project', text:'Current approval state', records:
  Array.from({length: 10}, (_,i) => ({ id:'card-' + i, approved: false }))};

it('uses smaller record changes only for safe stable sections and explicitly removes old sections', () => {
  const before = [rules, approvals];
  expect(contextChange(before, before)).toBe('');
  const next = { ...approvals, records: [...approvals.records!.slice(2), {id:'card-0',approved:true},{id:'card-11',approved:false}] };
  const delta = contextChange([rules, next], before);
  expect(delta).toContain('"remove":["card-1"]');
  expect(delta).toContain('"card-0","approved":true');
  expect(delta).toContain('"card-11"');
  expect(delta).not.toContain('card-2');
  expect(delta).not.toContain('Rules');
  expect(contextChange([rules], before)).toContain('[Approvals] Removed');
  expect(contextChange([{...approvals, records:[]}], [approvals])).not.toContain('card-');
  expect(contextChange(before)).toContain(rules.text);
  expect(contextEstimate(before, '', [])).toMatchObject({added:0, task:0, tools:0, conversation:0});
});
