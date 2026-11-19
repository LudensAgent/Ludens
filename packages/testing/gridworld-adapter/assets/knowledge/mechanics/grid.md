# Grid mechanics

A gridworld is a bounded rectangular arrangement of cells. Each cell is either
open or solid. Solid cells cannot be entered. The world reports a width and a
height in cells.

An agent occupies exactly one open cell. A move changes one horizontal or
vertical coordinate by one cell. A move into a solid cell or outside the world
is rejected; the agent keeps its previous position.

Cell coordinates are integers. The horizontal axis is x, the vertical layer
index is y, and the depth axis is z in the spatial representation. The spatial
frame declares these axes and their directions.

The gridworld has no game clock. Time-dependent mechanics are unsupported.
