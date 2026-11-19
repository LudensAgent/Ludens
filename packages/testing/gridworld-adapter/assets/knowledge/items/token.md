# Token items

A token has the item identity `item.token`. A token may be present on a cell.
The world can hold more than one token. A token has no use, value, or recipe in
this test world.

A pick operation succeeds only when a token is present on the agent's current
cell. On success, one token is removed from that cell and the inventory count
for `item.token` increases by one.

A drop operation succeeds only when the inventory holds at least one token. On
success, one token is placed on the agent's current cell and the inventory
count decreases by one.

A rejected item operation leaves the world unchanged.
