- **Fixed: saving an open quiz question or Jeopardy challenge no longer undoes
  a move (#990).** Moving an item while its editor was open and then saving put
  it back where it had been. Saving while a move was still being written could
  also restore the old text in the store, with the new text still on screen.
  The editor now follows the list, and **Save changes** and **Delete** wait
  for the move, which could also bring back an item deleted meanwhile.
