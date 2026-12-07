# Run inside Blender:  blender -b [file.blend] --python to_glb.py -- <input> <output.glb>
# Converts anything Blender can import into a Z-up, unit-preserving GLB for the Easy3D Key viewer.
import sys
import bpy

argv = sys.argv[sys.argv.index('--') + 1:]
src, dst = argv[0], argv[1]
ext = src.rsplit('.', 1)[-1].lower()


def run(op, **kw):
    r = op(**kw)
    if 'FINISHED' not in r:
        raise RuntimeError('import failed: %s' % (r,))


if ext != 'blend':
    # start from an empty scene
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if ext in ('usd', 'usda', 'usdc', 'usdz'):
        run(bpy.ops.wm.usd_import, filepath=src)
    elif ext == 'obj':
        run(bpy.ops.wm.obj_import, filepath=src)
    elif ext == 'stl':
        run(bpy.ops.wm.stl_import, filepath=src)
    elif ext == 'ply':
        run(bpy.ops.wm.ply_import, filepath=src)
    elif ext == 'fbx':
        run(bpy.ops.import_scene.fbx, filepath=src)
    elif ext in ('glb', 'gltf'):
        run(bpy.ops.import_scene.gltf, filepath=src)
    elif ext == 'dae':
        run(bpy.ops.wm.collada_import, filepath=src)
    elif ext == 'abc':
        run(bpy.ops.wm.alembic_import, filepath=src)
    else:
        raise RuntimeError('EASY3DKEY: unsupported format .%s' % ext)

# turn curves / text / metaballs into meshes so they export as geometry
for ob in list(bpy.context.scene.objects):
    if ob.type in {'CURVE', 'SURFACE', 'FONT', 'META'}:
        try:
            bpy.ops.object.select_all(action='DESELECT')
            ob.select_set(True)
            bpy.context.view_layer.objects.active = ob
            bpy.ops.object.convert(target='MESH')
        except Exception as e:  # noqa
            print('EASY3DKEY: could not convert', ob.name, e)

# Blender units -> millimetres for the viewer. Default scenes (unit scale 1.0) are read as 1 unit = 1 mm,
# the usual convention for 3D printing. A custom unit scale (e.g. 0.001 for "mm" scenes) is honoured.
if ext == 'blend':
    sl = bpy.context.scene.unit_settings.scale_length
    if abs(sl - 1.0) > 1e-9:
        f = sl * 1000.0
        for ob in bpy.context.scene.objects:
            if ob.parent is None:
                ob.location = ob.location * f
                ob.scale = ob.scale * f

kwargs = dict(
    filepath=dst,
    export_format='GLB',
    export_yup=False,          # keep Z-up, the viewer / STL convention
    export_apply=True,         # apply modifiers
    use_visible=True,
    export_cameras=False,
    export_lights=False,
    export_materials='NONE',
)
try:
    bpy.ops.export_scene.gltf(**kwargs)
except TypeError as e:
    # older/newer Blender: drop whichever keyword it rejects
    print('EASY3DKEY: retrying export without optional args:', e)
    for k in ('export_materials', 'export_apply', 'use_visible', 'export_cameras', 'export_lights'):
        kwargs.pop(k, None)
    bpy.ops.export_scene.gltf(**kwargs)
