import { spawn, execSync } from 'child_process';
import fs from 'fs';

const JUST_UPDATED_FILE = './boxy_just_updated.json';

function startBoxy() {
  console.log("boxy start"); 
  const boxy = spawn('pnpm', ['start'], { stdio: 'inherit', shell: true }); 
  
  boxy.on('close', (code) => {
    if (code === 0) {
      console.log("new code got");
      try { 
        execSync('git fetch --all');
        execSync('git reset --hard origin/main'); 
        execSync('pnpm install'); // just in case but i hope pnpm doesnt' pull some garbage mess this up
        fs.writeFileSync(JUST_UPDATED_FILE, JSON.stringify({ updatedAt: Date.now() }));
      } catch (err) {
        console.error("Failed to pull latest code:", err.message);
      }
      startBoxy(); 
    } else {
      console.log(`Boxy crashed with code ${code}!`);
      let shouldRevert = false;
      if (fs.existsSync(JUST_UPDATED_FILE)) {
        try {
          const { updatedAt } = JSON.parse(fs.readFileSync(JUST_UPDATED_FILE, 'utf-8'));
          shouldRevert = Date.now() - updatedAt < 120_000;
        } catch (err) {
          console.error("Failed to read update marker:", err.message);
        } finally {
          try {
            fs.unlinkSync(JUST_UPDATED_FILE);
          } catch (err) {
            console.error("Failed to remove update marker:", err.message);
          }
        }
      }

      if (shouldRevert) {
        try {
          const brokenSha = execSync('git rev-parse HEAD').toString().trim();
          execSync('git reset --hard HEAD~1');
          const safeSha = execSync('git rev-parse HEAD').toString().trim();
          fs.writeFileSync('./boxy_revert_pending.json', JSON.stringify({ brokenSha, safeSha }));
          console.log(`Reverted to ${safeSha}`);
        } catch (err) {
          console.error("I AM A FAILURE", err.message);
        }
      } else {
        console.log("Runtime crash (not right after an update), restarting without reverting.");
      }

      startBoxy();
    }
  });
}

startBoxy();