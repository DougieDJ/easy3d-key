# Easy3D Key

Fix, resize, cut and brand your 3D models. Runs on your own computer, nothing goes to the internet.

![Easy3D Key: a cut plane with keys placed in each piece](docs/screenshot-cut-with-keys.png)

> ### Made for resin printing, works for FDM too
> I made this mainly for **resin printers**, so the starting sizes and gaps are for resin. Printing on an **FDM printer**? You can change them: the gaps round keys, joints and pegs, the wall thicknesses, and the thinnest wall to allow. Make the gaps a little bigger, then print one small test before the whole model.

> **Need to fix lots of files at once?** To bulk-repair models and make them watertight, use [Easy 3D Repair (bulk)](https://github.com/DougieDJ/easy3d-repair).

## Start in 3 steps
1. Install [Node.js](https://nodejs.org) (once, the **LTS** version).
2. Start it:
   - **Windows:** double-click **start.bat**
   - **Mac:** double-click **start.command**
   - **Linux:** run `./start.sh` in a terminal in this folder
3. Drop a 3D file into the browser window.

> **First run takes a minute** while it downloads its libraries. Keep the black window open while you use the app, and close it to quit.
> **Browser didn't open?** Go to <http://localhost:3333>.
> **Windows says "protected your PC"?** Click **More info**, then **Run anyway**. If you downloaded a ZIP, right-click it, choose **Extract All**, and run from the extracted folder.
> **Mac says it can't be opened?** Right-click **start.command**, choose **Open**.

## Use it from other computers at home
Your strong PC can do the heavy work for a weaker one on the same Wi-Fi or network.

1. On the strong PC, start this file **instead of** the normal one:
   - **Windows:** double-click **start-network.bat**
   - **Mac:** double-click **start-network.command**
   - **Linux:** run `./start-network.sh`
2. It shows an address like `http://192.168.1.20:3333`. Type that in the browser of the other computer. Nothing needs to be installed there.
3. Everyone works on their own model. Files are opened from, and saved to, the computer you sit at.

> **First time:** if your computer asks to allow incoming connections, allow it (Windows: **private networks**).
> **Page doesn't open?** Check that both are on the same Wi-Fi (not a guest network) and that the strong PC is awake with its window open.
> **Good to know:** there is no password, so anyone on your network can use it while it runs. They can't see your files or each other's models. The normal start file keeps the app private to your own computer.

## What can you do?
- **Resize**: type the real size in mm.
- **Repair**: one click makes the model watertight.
- **Crop**: slice off a base or a head.
- **Cut with keys**: split a model into parts that click back together.
- **Hide the cut**: let a cut follow the edge of a sleeve, belt, glove, boot, collar or hair, so you hardly see where the parts meet.
- **Add logos and text**: raised or engraved, wrapped onto curved surfaces.
- **Split into parts**: separate pieces become their own parts.
- **Pick pieces**: files made of named objects (a game model: body, hair, weapons…) can be grouped by those objects, not by hundreds of loose bits. Tick objects in the 3D view, leave some out, export each group as its own STL.
- **Dowel and nut holes, and cut-outs**: add holes for your own hardware, square or rectangular holes, or cut out the shape of another file (a display stand, say).
- **Lego**: connect the model to real Lego or Duplo. Cut axle, pin and bar holes or stud sockets into it, or add printed axles, pins, studs and plates. The Lego keeps its real size when you resize the model. (Not made or approved by the LEGO Group.)
- **Joints**: make a figure poseable, with ball joints or hinges sized to fit the limb. [See all eight](#joints).
- **Hollow**: make some pieces light and keep others solid. Tick pieces, set their wall from 0.1 to 2 mm, then do the next group with another wall.
- **Clothes**: turn a figure's clothes into thin shells that clip over the body with small pegs, for an FDM printer. The body gets the holes and the room for them.
- **Printable check**: find walls too thin to 3D print.
- **Export**: STL, or a ZIP with one STL per part.

## See it in pictures

### Scaling
![The dog set to 150 mm tall, inside a cage the size of the print bed](docs/pics/scale.jpg)
- Type the real size in mm. With **Keep proportions** ticked, the other two sizes follow.
- Opened far too big or small? Change **File units** to cm, metres or inches.
- **Measure along the model**: click points, such as foot to head, and type how long that should be.
- **Print bed cage** shows if it fits your printer.
- Set the size first. Keys, joints, holes and pegs are in real mm.

### Cuts
**Cut with keys**

![A key in the middle of the dog, and the two parts after the cut](docs/pics/cut-keys.jpg)
- Put a flat plane anywhere, move it and tilt it.
- Keys are placed for you, so the parts line up and fit back together.
- Choose the key shape: cone, peg, dovetail, plug, rod, FDM clip, or a flat cut with no key.
- Set how loose the key sits in its socket.

**Several cuts at once**

![Three planes on the dog, each with its own keys](docs/pics/planes.jpg)
- Every plane has its own place, angle and keys.
- Click an arm or leg to put a plane straight across it.
- One button makes all the cuts.

**Hide the cut**

![The cut follows the collar, so the head lifts out of the neck](docs/pics/cut-hide.jpg)
- The cut follows an edge that is already there: a collar, sleeve, belt or boot.
- An orange line shows where the parts will come apart.
- One part drops in behind the other, so you hardly see where they meet.

**FDM clips and plugs**

![Left: snap clips across a cut. Right: a plug in the neck](docs/pics/cut-clip.jpg)
- **FDM clip** (left): print the parts in resin and the springy clips on an FDM printer.
- **Plug** (right): follows the whole outline, good for a neck or an ankle.
- **Save test** makes a small test print, so you can find the gap that fits your printers.

### Joints
Click a limb and the joint is sized to fit it. Each picture shows the joint in the leg, then the same pieces pulled apart. (The screw isn't drawn for **Two cups** and **One cup and washer**.)

<table>
<tr>
<td width="50%" valign="top"><b>Ball joint on a metal rod</b><br><img src="docs/pics/joint-rod.jpg" alt="Ball joint on a metal rod: in the leg, and its pieces pulled apart"><ul><li>Turns on a piece of rod, wire or a drill bit, from 0.5 mm</li><li>Glue the rod in the socket, leave it loose in the ball</li><li>The usual choice: no small screws to crack rigid resin</li></ul></td>
<td width="50%" valign="top"><b>Ball joint with a screw and nut</b><br><img src="docs/pics/joint-bolt.jpg" alt="Ball joint with a screw and nut: in the leg, and its pieces pulled apart"><ul><li>Same slide-in ball, held by a screw and nut</li><li>Tighten the screw to hold a pose</li><li>Best for bigger joints, M5 and up</li></ul></td>
</tr>
<tr>
<td width="50%" valign="top"><b>3-joint ball, open front</b><br><img src="docs/pics/joint-clamp.jpg" alt="3-joint ball, open front: in the leg, and its pieces pulled apart"><ul><li>No screw and no rod: two printed claspers hold the ball</li><li>Swings furthest between the claspers, up to 80° each way</li><li>Glue only the outside of the claspers</li></ul></td>
<td width="50%" valign="top"><b>3-joint ball, ring</b><br><img src="docs/pics/joint-ring.jpg" alt="3-joint ball, ring: in the leg, and its pieces pulled apart"><ul><li>No screw and no rod: two half rings close round the ball</li><li>Tilts the same every way, up to about 44°</li><li>Claspers get thicker on balls under 10 mm, so they stay strong</li></ul></td>
</tr>
<tr>
<td width="50%" valign="top"><b>Two cups</b><br><img src="docs/pics/joint-two.jpg" alt="Two cups: in the leg, and its pieces pulled apart"><ul><li>Two cups squeeze the ball when you tighten the screw</li><li>Loosen to move it, tighten to hold a pose</li><li>Tilts sideways about 20°, and you can change that</li></ul></td>
<td width="50%" valign="top"><b>One cup and washer</b><br><img src="docs/pics/joint-one.jpg" alt="One cup and washer: in the leg, and its pieces pulled apart"><ul><li>One cup and a small printed washer under the screw head</li><li>Less to print than two full cups</li><li>Same screw sizes as two cups: M1 to M5</li></ul></td>
</tr>
<tr>
<td width="50%" valign="top"><b>Hinge</b><br><img src="docs/pics/joint-hinge.jpg" alt="Hinge: in the leg, and its pieces pulled apart"><ul><li>Bends one way and back, like a door: knees, elbows, wings</li><li>Turns on a bolt from M1 to M10, or a printed pin</li><li>Set how far it bends each way</li></ul></td>
<td width="50%" valign="top"><b>Tube hinge</b><br><img src="docs/pics/joint-tube.jpg" alt="Tube hinge: in the leg, and its pieces pulled apart"><ul><li>A round hinge that follows the shape of a round limb</li><li>The nut and bolt head sit on the outside</li><li>Both halves come out as part of the limbs</li></ul></td>
</tr>
</table>

- Limbs already bent? Click both, and the joint bends to match.
- For every ball joint you can set the **space round the ball**: 0.1 mm to start, from 0.01 to 1 mm.
- Blue and orange can come out as part of the limbs, or on their own to glue in.

### Dowels, nuts and holes
![A rod hole, a nut and a square hole in the dog, before and after cutting](docs/pics/dowels.jpg)
- **Dowel hole**: stand the model on a wooden or metal rod.
- **Nut**: hide a nut inside, so you can screw in a bolt or a hook.
- **Square or rectangle**: any size and depth, or all the way through.
- **Your own shape**: cut out the shape of another 3D file, such as a display stand.
- You get a warning if a hole breaks out of the side.

### Weapons
![The grip is marked in pink, then the spear comes out of the hand](docs/pics/weapon.jpg)
- Click the handle above and below the hand to mark the grip.
- The weapon becomes its own part, and the hand gets a clean round hole.
- A spear or staff slides through in one piece. A sword or axe can come in two pieces that lock with a twist.
- Set the hole size and how loose the handle is.

### Clothes
![The tunic is picked, then split into a front and a rear shell](docs/pics/clothes.jpg)
- Turns clothes into thin shells that clip over the body, made to print on an **FDM printer**.
- Split them front and rear, left and right, or not at all.
- Small pegs hold them on, and the matching holes are cut in the body.
- Set the thickness, the gap to the body, and the size and number of pegs.
- The clothes must be a separate piece in your file.

### Printable check
![Areas that are too thin to print show up in red](docs/pics/print-check.jpg)
- Shows walls that are too thin to print in **red**, at the size the model is now.
- You choose the thinnest wall to allow: 0.2 to 1 mm. Go higher for FDM.
- **Thicken thin areas** fixes just those spots. Sharp tips can stay a little thin.
- You can also find and delete tiny loose bits.

## Quick guide: cut a model with planes and keys
A **plane** is a flat cut. A **key** is a joint that is added on both sides of the cut so the pieces fit back together.

1. **Drop the file in** and set the size.
2. Press **Repair model** until it says **Watertight ✓**.
3. Open the **Cut with keys** tab. Keys are placed for you.
4. **Move the plane**: type a position, use **−** / **+**, or drag the slider.
5. **Tilt the plane**: use the tilt boxes, or click **Move this plane across a limb** and click an arm or leg.
6. **Change the keys**:
   - **+ Add key** adds one.
   - **Auto-place** resets them.
   - Drag a key to move it.
   - **Delete** removes it.
7. **Need more cuts?** Open the **Planes** tab and press **Add another plane**.
8. Press the blue **Cut** button at the bottom. **Undo** takes it back.
9. Press **Export** to get a ZIP with one STL per part.

### Hide the cut
1. Put the plane close to an edge that goes all the way round: a sleeve, belt, glove, boot, collar or hair. Tilt it the way the edge runs.
2. Click the key, then open **Key shape & fit**, **Advanced: hide the cut** and tick the box.
3. An **orange line** shows where the parts will come apart. Wrong edge? Move the plane closer to the right one, or lower **Look within**.
4. Press **Cut**. One part keeps the clothing as a skin, the other drops in behind it, with the key at the bottom.

> **Tip:** a plane section with no key is **not cut**. Press **Esc** to cancel any "click on the model" mode.

## Quick tips
- **Several files at once?** Drop them together and each becomes its own part.
- **Logo?** Drop a PNG or SVG on the window.
- **Wrong direction or size?** Use the **Rotate** buttons, **Y-up → Z-up** or **File units**.
- **Hands holding a sword or staff?** The **Weapons** tab takes the weapon out of the hands.
- **Made a mistake?** Almost everything has an **Undo**.

## Files it opens
STL, 3MF, AMF, PLY, STEP, IGES, OBJ, FBX, glTF/GLB, USD, WRL, DAE, DXF (and BLEND or Alembic .abc if Blender is installed). DWG can't be read: export STEP or DXF instead.

## Want every detail?
See the [full details](docs/DETAILS.md) for every button and option.

## License
Licensed under the **Apache License 2.0 with the Commons Clause v1.0** (see [LICENSE](LICENSE)).
You can download, use, modify and contribute via pull requests, but you may not **sell** the software
(this includes charging for hosting it or for support/consulting whose value comes substantially from it).
Note: because of the Commons Clause this is "source-available", not OSI-approved open source.
