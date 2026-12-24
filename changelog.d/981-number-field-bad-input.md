- **Fixed: a mistyped number no longer resets an admin setting (#981).**
  Text such as `12-` or `5e` in a numeric setting snaps back to the stored
  value with "Whole numbers only", instead of clearing the setting and showing
  "Saved". A Jeopardy hint price that is not a number holds **Save changes**
  until it is fixed or emptied. Emptying either one still means the default.
