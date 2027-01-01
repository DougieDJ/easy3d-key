# Easy3D Key

Fix, resize, cut and brand your 3D models. Runs on your own computer, nothing goes to the internet.

![Easy3D Key: a cut plane with keys placed in each piece](docs/screenshot-cut-with-keys.png)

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
- **Joints**: make a figure poseable. Click a limb and a **ball joint** (turns every way, on a glued metal rod, a screw, or the **3-joint ball** with no screw at all) or a **hinge** (bends one way and back like a door, with a bolt from M1 to M10 as its pin, for knees, elbows and wings; also as a round **tube hinge** that sits neatly in a round limb) is sized to fit it, with pockets cut into both limbs so it hides inside. If the model is posed with bent arms or legs, click both limbs and the joint bends to match. Tighten the screw to hold a pose.
- **Hollow**: make some pieces light and keep others solid. Tick pieces, set their wall from 0.1 to 2 mm, then do the next group with another wall.
- **Clothes**: turn a figure's clothes into thin shells that clip over the body with small pegs, for an FDM printer. The body gets the holes and the room for them.
- **Printable check**: find walls too thin to 3D print.
- **Export**: STL, or a ZIP with one STL per part.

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

![The Planes tab with two planes, each with its own keys](docs/screenshot-planes.png)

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
