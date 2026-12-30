- **Fixed: a progress reset that fails partway keeps the projector's recent
  solves in step (#996).** When **reset progress** on the Support tab stops with
  an error, the feed drops the solves whose delete was confirmed and keeps the
  rest. If the box cannot read the contestant's solves first, the reset now
  stops before it deletes any progress. **Delete contestant** can stop there
  too, after the account is gone. Run the same action again to finish.
