import fs from 'node:fs';

const data = JSON.parse(fs.readFileSync('fomo-traders.json', 'utf8'));
console.log('=== API RESPONSES ===');
data.apiResponses.forEach((r, i) => {
  console.log(`\n--- ${i+1}. ${r.url} ---`);
  console.log(r.body.slice(0, 3000));
  console.log('...');
});