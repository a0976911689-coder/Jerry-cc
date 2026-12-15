# Blender 4.x/5.x — WXC character production starter (v2: saffron monk after reference photo). Run in a NEW Blender file.
# Coordinates: +Z up, -Y forward. Units in metres. No third-party assets.
# This is an editable procedural BLOCKOUT, not a finished sculpt or historically verified likeness.
import bpy, math, os
from mathutils import Vector
from pathlib import Path
from math import sin, cos, pi

OUT = Path(bpy.path.abspath('//')) / 'WXC_character_assets' if bpy.data.filepath else Path.home() / 'WXC_character_assets'
OUT.mkdir(parents=True, exist_ok=True)

def material(name, rgb, rough=.75):
    m=bpy.data.materials.new(name); m.diffuse_color=(*rgb,1); m.use_nodes=True
    p=m.node_tree.nodes.get('Principled BSDF'); p.inputs['Base Color'].default_value=(*rgb,1); p.inputs['Roughness'].default_value=rough
    return m
skin=material('Skin | warm matte',(.55,.32,.20)); dark=material('Hair | charcoal',(.026,.021,.019)); eye=material('Iris | dark brown',(.045,.025,.016)); sclera=material('Eye | ivory',(.74,.69,.59)); lip=material('Lip | muted',(.32,.13,.10)); monkcloth=material('Monk | saffron satin robe',(.44,.13,.006),.42); inner=material('Monk | saffron lining',(.30,.06,.004),.5); collarmat=material('Monk | collar band',(.30,.085,.004),.5); sashmat=material('Monk | black cloth sash',(.012,.012,.013),.8); kidcloth=material('Traveler | faded indigo',(.08,.18,.23)); kidinner=material('Traveler | linen',(.56,.47,.33)); shoe=material('Footwear | black cloth',(.015,.013,.012)); belt=material('Binding | woven brown',(.17,.09,.045)); packmat=material('Travel sack | hemp',(.37,.29,.17))

def mesh_obj(name, verts, faces, mat, col):
    mesh=bpy.data.meshes.new(name+' mesh'); mesh.from_pydata(verts,[],faces); mesh.update()
    o=bpy.data.objects.new(name,mesh); col.objects.link(o); o.data.materials.append(mat)
    for p in mesh.polygons:p.use_smooth=True
    return o

def ellipsoid(name, center, scale, mat, col, n=32, rows=20):
    # Pole-safe smooth quad surface with triangular caps.
    x,y,z=center; sx,sy,sz=scale; v=[(x,y,z-sz)]; f=[]
    for j in range(1,rows):
        t=-pi/2+pi*j/rows
        for i in range(n):
            a=2*pi*i/n; v.append((x+sx*cos(t)*cos(a),y+sy*cos(t)*sin(a),z+sz*sin(t)))
    top=len(v); v.append((x,y,z+sz))
    for i in range(n): f.append((0,1+(i+1)%n,1+i))
    for j in range(rows-2):
        a=1+j*n; b=a+n
        for i in range(n): k=(i+1)%n; f.append((a+i,a+k,b+k,b+i))
    a=1+(rows-2)*n
    for i in range(n):f.append((a+i,a+(i+1)%n,top))
    return mesh_obj(name,v,f,mat,col)

def loft(name, rings, mat, col, n=64, folds=0, cap=True):
    # rings: (z, x center, y center, half width, half depth)
    v=[]; f=[]
    for j,(z,x,y,rx,ry) in enumerate(rings):
        for i in range(n):
            a=2*pi*i/n; k=1+folds*(.62*sin(9*a+.42*j)+.38*sin(15*a-.25*j))
            v.append((x+rx*cos(a)*k,y+ry*sin(a)*k,z))
    for j in range(len(rings)-1):
        for i in range(n):k=(i+1)%n; a=j*n; b=a+n; f.append((a+i,a+k,b+k,b+i))
    if cap:
        f += [tuple(reversed(range(n))),tuple((len(rings)-1)*n+i for i in range(n))]
    return mesh_obj(name,v,f,mat,col)

def tube(name, points, radii, mat,col,n=24, folds=0, cap=True):
    v=[]; f=[]; ps=list(map(Vector,points))
    for j,p in enumerate(ps):
        axis=(ps[min(j+1,len(ps)-1)]-ps[max(0,j-1)]).normalized()
        a=axis.cross(Vector((0,1,0)))
        if a.length<.001:a=axis.cross(Vector((1,0,0)))
        a.normalize(); b=axis.cross(a).normalized(); rx,ry=radii[j]
        for i in range(n):
            t=2*pi*i/n; k=1+folds*sin(7*t+j*.55); v.append(tuple(p+k*(rx*cos(t)*a+ry*sin(t)*b)))
    for j in range(len(ps)-1):
        for i in range(n):k=(i+1)%n;a=j*n;b=a+n;f.append((a+i,a+k,b+k,b+i))
    if cap:f.append(tuple(reversed(range(n))))
    if cap is True:f.append(tuple((len(ps)-1)*n+i for i in range(n)))
    return mesh_obj(name,v,f,mat,col)

def cord(name, points, radius, mat, col):
    c=bpy.data.curves.new(name,'CURVE'); c.dimensions='3D'; c.bevel_depth=radius; c.bevel_resolution=3
    s=c.splines.new('POLY'); s.points.add(len(points)-1)
    for p,q in zip(s.points,points):p.co=(*q,1)
    o=bpy.data.objects.new(name,c);col.objects.link(o);c.materials.append(mat)
    bpy.ops.object.select_all(action='DESELECT');o.select_set(True);bpy.context.view_layer.objects.active=o;bpy.ops.object.convert(target='MESH');return bpy.context.object

def distance(p,a,b):
    d=b-a; t=max(0,min(1,(p-a).dot(d)/max(d.length_squared,1e-9)));return (p-a-t*d).length

def bind(o,rig,defs,names=None,rigid=None):
    if rigid:
        g=o.vertex_groups.new(name=rigid);g.add(list(range(len(o.data.vertices))),1,'REPLACE')
    else:
        names=names or list(defs); gs={n:o.vertex_groups.new(name=n) for n in names}
        for v in o.data.vertices:
            p=o.matrix_world@v.co
            scores=sorted([(1/(distance(p,Vector(defs[n][0]),Vector(defs[n][1]))+.045)**4,n) for n in names],reverse=True)[:3]
            total=sum(w for w,n in scores)
            for w,n in scores:gs[n].add([v.index],w/total,'REPLACE')
    m=o.modifiers.new('Skin deformation','ARMATURE');m.object=rig; m.use_deform_preserve_volume=True
    o.parent=rig; o.matrix_parent_inverse=rig.matrix_world.inverted()

def character(label,H,monk):
    col=bpy.data.collections.new('WXC | '+label);bpy.context.scene.collection.children.link(col)
    s=H/1.72; P=lambda x,y,z:(x*s,y*s,z*s)
    cloth=monkcloth if monk else kidcloth; lining=inner if monk else kidinner
    defs={}
    def bone(n,a,b,p=None):defs[n]=(P(*a),P(*b),p)
    bone('pelvis',(0,0,.84),(0,0,1.0));bone('spine',(0,0,1.0),(0,0,1.20),'pelvis');bone('chest',(0,0,1.20),(0,0,1.43),'spine');bone('neck',(0,0,1.43),(0,0,1.49),'chest');bone('head',(0,0,1.49),(0,0,1.72),'neck')
    for sign,k in [(1,'L'),(-1,'R')]:
        bone('upper_arm.'+k,(sign*.17,0,1.40),(sign*.25,-.03,1.12),'chest');bone('forearm.'+k,(sign*.25,-.03,1.12),(sign*.28,-.06,.86),'upper_arm.'+k);bone('hand.'+k,(sign*.28,-.06,.86),(sign*.29,-.07,.76),'forearm.'+k)
        bone('thigh.'+k,(sign*.10,0,.86),(sign*.10,0,.49),'pelvis');bone('shin.'+k,(sign*.10,0,.49),(sign*.10,0,.12),'thigh.'+k);bone('foot.'+k,(sign*.10,0,.12),(sign*.10,-.15,.06),'shin.'+k)
    arm=bpy.data.armatures.new(label+' Skeleton');rig=bpy.data.objects.new(label+' Rig',arm);col.objects.link(rig);rig.show_in_front=True
    bpy.ops.object.select_all(action='DESELECT');rig.select_set(True);bpy.context.view_layer.objects.active=rig;bpy.ops.object.mode_set(mode='EDIT')
    for n,(a,b,p) in defs.items():
        e=arm.edit_bones.new(n);e.head=a;e.tail=b
        if p:e.parent=arm.edit_bones[p]
    bpy.ops.object.mode_set(mode='OBJECT')
    def E(n,c,sc,m,r):
        o=ellipsoid(label+' '+n,P(*c),P(*sc),m,col);bind(o,rig,defs,rigid=r);return o
    def L(n,rings,m,folds,weights):
        o=loft(label+' '+n,[P(z,x,y)+P(rx,ry,0)[:2] for z,x,y,rx,ry in rings],m,col,folds=folds);bind(o,rig,defs,names=weights);return o
    def T(n,pts,rad,m,weights,folds=.025,cap=True):
        o=tube(label+' '+n,[P(*p) for p in pts],[(a*s,b*s) for a,b in rad],m,col,folds=folds,cap=cap);bind(o,rig,defs,names=weights);return o
    def C(n,pts,r,m,b):
        o=cord(label+' '+n,[P(*p) for p in pts],r*s,m,col);bind(o,rig,defs,rigid=b);return o
    # Sculpt-ready head silhouette: tapered jaw, cheekbones and cranium, no oversized cartoon head.
    hr=[(1.475,0,-.010,.033,.047),(1.49,0,-.014,.053,.065),(1.52,0,-.005,.072,.079),(1.55,0,0,.085,.084),(1.59,0,.002,.090,.088),(1.63,0,.009,.088,.088),(1.67,0,.014,.076,.079),(1.70,0,.015,.050,.056),(1.72,0,.015,.008,.012)]
    head=L('Head base',hr,skin,0,['head']); E('Neck',(0,.005,1.455),(.047,.043,.065),skin,'neck')
    # Low-relief features are intentionally placeholders for manual sculpting, not a final likeness.
    for sign,k in [(1,'L'),(-1,'R')]:
        E('Ear '+k,(sign*.087,.001,1.565),(.014,.023,.029),skin,'head');E('Eye '+k,(sign*.034,-.079,1.587),(.021,.010,.010),sclera,'head');E('Iris '+k,(sign*.034,-.088,1.587),(.006,.0025,.007),eye,'head')
        C('Brow '+k,[(sign*.014,-.081,1.609),(sign*.033,-.085,1.613),(sign*.054,-.077,1.608)],.0022,dark,'head')
    E('Nose bridge',(0,-.082,1.576),(.013,.012,.027),skin,'head');E('Nose tip',(0,-.098,1.559),(.016,.013,.011),skin,'head')
    C('Mouth',[(-.023,-.079,1.531),(0,-.086,1.529),(.023,-.079,1.531)],.0024,lip,'head')
    if not monk:
        E('Hair cap',(0,.014,1.653),(.091,.090,.075),dark,'head');E('Hair knot',(0,.04,1.731),(.039,.042,.037),dark,'head')
    # Layered garment meshes, continuous silhouette with fabric folds, wrap seam and sash.
    hem=.10 if monk else .63
    L('Outer garment',[(hem,0,.005,.265 if monk else .205,.16 if monk else .135),(hem+.08,0,.005,.25 if monk else .20,.15 if monk else .13),(.80,0,0,.19,.12),(.95,0,0,.163,.109),(1.08,0,0,.159,.104),(1.23,0,0,.183,.117),(1.36,0,0,.195,.106),(1.41,0,0,.171,.093),(1.45,0,0,.065,.055)],cloth,.035,['pelvis','spine','chest','thigh.L','thigh.R','shin.L','shin.R'] if monk else ['pelvis','spine','chest'])
    L('Inner collar',[(1.33,0,-.023,.10,.086),(1.40,0,-.012,.08,.071),(1.46,0,0,.056,.05)],collarmat if monk else lining,0,['chest','neck'])
    C('Cross collar',[(.07,-.072,1.445),(.05,-.106,1.37),(-.02,-.124,1.27),(-.10,-.11,1.15),(-.15,-.085,1.06)],.016 if monk else .011,collarmat if monk else lining,'chest')
    C('Other collar',[(-.064,-.070,1.445),(-.05,-.104,1.38),(-.025,-.118,1.33)],.013 if monk else .009,collarmat if monk else lining,'chest')
    L('Waist sash',[(.97,0,0,.172,.122),(1.02,0,0,.171,.121),(1.06,0,0,.166,.117)],sashmat if monk else belt,.012,['pelvis','spine'])
    if monk:
        C('Sash knot',[(-.05,-.123,1.03),(-.02,-.13,1.015),(.0,-.125,1.03)],.018,sashmat,'spine')
        T('Sash tail A',[(-.03,-.128,1.0),(-.035,-.135,.88),(-.03,-.14,.76)],[(.024,.007),(.024,.007),(.022,.006)],sashmat,['pelvis','thigh.R'],0)
        T('Sash tail B',[(-.005,-.128,1.0),(.0,-.134,.9),(.005,-.138,.81)],[(.022,.007),(.022,.007),(.02,.006)],sashmat,['pelvis','thigh.L'],0)
    for sign,k in [(1,'L'),(-1,'R')]:
        sp=[(sign*.15,0,1.40),(sign*.21,-.01,1.31),(sign*.25,-.03,1.12),(sign*.27,-.05,.98),(sign*.285,-.065,.87)]
        sr=[(.08,.085),(.085,.088),(.095,.09),(.125,.105),(.15,.115)] if monk else [(.07,.075),(.072,.075),(.068,.065),(.058,.055),(.05,.048)]
        T('Sleeve '+k,sp,sr,cloth,['upper_arm.'+k,'forearm.'+k],.04,cap='start' if monk else True)
        if monk:T('Sleeve lining '+k,[(sign*.276,-.055,.95),(sign*.284,-.064,.875)],[(.115,.09),(.14,.108)],lining,['forearm.'+k],0)
        E('Wrist '+k,(sign*.282,-.062,.84),(.026,.024,.045),skin,'forearm.'+k)
        E('Palm '+k,(sign*.288,-.068,.785),(.022,.030,.042),skin,'hand.'+k)
        # Fingers are short individual meshes for later hand sculpt and finger rig.
        for i in range(4):E('Finger '+k+str(i),(sign*.292,-.083+.011*i,.745+.004*abs(i-1.5)),(.008,.0075,.021),skin,'hand.'+k)
        E('Thumb '+k,(sign*.28,-.095,.79),(.009,.010,.022),skin,'hand.'+k)
        T('Trouser '+k,[(sign*.09,0,.85),(sign*.095,0,.65),(sign*.10,0,.49),(sign*.10,0,.25),(sign*.10,-.005,.10)],[(.05,.055) if monk else (.066,.07),(.052,.056) if monk else (.07,.072),(.05,.054) if monk else (.062,.066),(.046,.05) if monk else (.052,.055),(.044,.046) if monk else (.047,.048)],shoe if monk else cloth,['thigh.'+k,'shin.'+k])
        E('Shoe '+k,(sign*.10,-.05,.045),(.052,.115,.04),shoe,'foot.'+k)
    if not monk:
        E('Hemp pack',(0,.136,1.22),(.116,.077,.15),packmat,'chest')
        for sign in [-1,1]:C('Pack strap',[(sign*.105,.095,1.35),(sign*.12,-.06,1.37),(sign*.10,-.12,1.23),(sign*.11,-.10,1.10)],.012,belt,'chest')
    # Do not invent the sacred statue likeness: separate placeholder attachment socket.
    if monk:
        o=bpy.data.objects.new(label+' | sacred statue attachment (replace with approved model)',None);col.objects.link(o);o.empty_display_type='CUBE';o.empty_display_size=.10*s;o.parent=rig;o.parent_type='BONE';o.parent_bone='chest';o.location=P(0,.16,0)
    # Editable animation actions. Frame 1-25 walk; separate idle loop.
    def pose(fr,vals):
        for n in rig.pose.bones:
            n.rotation_mode='XYZ';n.rotation_euler=vals.get(n.name,(0,0,0));n.keyframe_insert(data_path='rotation_euler',frame=fr,group=n.name)
    for action,frames in [('Walk',range(1,26,3)),('Idle',range(1,50,8))]:
        rig.animation_data_create();act=bpy.data.actions.new(label+' '+action);act.use_fake_user=True;rig.animation_data.action=act
        for fr in frames:
            t=2*pi*(fr-1)/(24 if action=='Walk' else 48);v={}
            if action=='Walk':
                for sign,k in [(1,'L'),(-1,'R')]:
                    q=sign*sin(t);st=.17 if monk else .28;v['thigh.'+k]=(st*q,0,0);v['shin.'+k]=(1.5*st*max(0,-q),0,0);v['upper_arm.'+k]=(-.15*q,0,0);v['forearm.'+k]=(.12*max(0,q),0,0)
                v['spine']=(0,.018*sin(t),0)
            else:v['chest']=(.009*sin(t),0,0);v['head']=(0,.015*sin(t),0)
            pose(fr,v)
        rig.animation_data.action=None
    for b in rig.pose.bones:b.rotation_euler=(0,0,0)
    return rig,col

# Isolate new scene, preserve original objects and files.
scene=bpy.data.scenes.new('WXC Characters | editable blockout');bpy.context.window.scene=scene
monk,mc=character('Yingxiang',1.72,True); kid,kc=character('Traveler',1.28,False)
monk.location.x=-.52;kid.location.x=.52
# Preview studio: neutral background, orthographic camera and area lights.
world=bpy.data.worlds.new('WXC Studio');world.use_nodes=True;world.node_tree.nodes['Background'].inputs[0].default_value=(.30,.16,.08,1);world.node_tree.nodes['Background'].inputs[1].default_value=.45;scene.world=world

stone=material('Set | courtyard stone',(.42,.38,.33),.9); lacquer=material('Set | red lacquer pillar',(.32,.035,.02),.5); gate=material('Set | gate beam',(.22,.03,.02),.6)
bpy.ops.mesh.primitive_plane_add(size=40,location=(0,1.5,0));bpy.context.object.name='Set floor';bpy.context.object.data.materials.append(stone)
for x in (-1.25,1.25):
    bpy.ops.mesh.primitive_cylinder_add(vertices=48,radius=.17,depth=3.2,location=(x,1.0,1.6));bpy.context.object.name='Set pillar';bpy.context.object.data.materials.append(lacquer)
bpy.ops.mesh.primitive_cube_add(location=(0,1.0,3.05));b=bpy.context.object;b.scale=(1.6,.16,.14);b.name='Set beam';b.data.materials.append(gate)
wall=material('Set | courtyard wall',(.10,.018,.01),.85)
bpy.ops.mesh.primitive_plane_add(size=1,location=(0,4.5,4),rotation=(pi/2,0,0));w=bpy.context.object;w.scale=(30,10,1);w.name='Set wall';w.data.materials.append(wall)
def point_at(o,target):o.rotation_euler=(Vector(target)-o.location).to_track_quat('-Z','Y').to_euler()
for name,loc,power,size,color in [('Key',(-3,-4,5),800,4,(1,.80,.58)),('Fill',(3,-2,3),350,3,(.68,.8,1)),('Rim',(0,3,4),600,3,(1,.87,.7))]:
    data=bpy.data.lights.new(name,'AREA');data.energy=power;data.shape='DISK';data.size=size;data.color=color;o=bpy.data.objects.new(name,data);scene.collection.objects.link(o);o.location=loc;point_at(o,(0,0,.95))
cd=bpy.data.cameras.new('Character sheet');cam=bpy.data.objects.new('Character sheet',cd);scene.collection.objects.link(cam);cam.location=(1.2,-6.5,1.6);point_at(cam,(0,0,1.0));cd.type='ORTHO';cd.ortho_scale=3.0;scene.camera=cam
scene.render.engine='CYCLES';scene.cycles.samples=48;scene.render.resolution_x=1400;scene.render.resolution_y=1400;scene.render.resolution_percentage=100;scene.frame_start=1;scene.frame_end=49;scene.frame_set(1)
# Preserve editable Blender file, use unique output names rather than overwriting existing work.
from datetime import datetime
stamp=datetime.now().strftime('%Y%m%d_%H%M%S')
blend=OUT/('WXC_characters_blockout_'+stamp+'.blend');bpy.ops.wm.save_as_mainfile(filepath=str(blend))
# Separate game exports (mesh + armature + fake-user actions). Inspect and refine weights before integration.
for rig,col in [(monk,mc),(kid,kc)]:
    bpy.ops.object.select_all(action='DESELECT')
    for o in col.objects:
        if o.type in {'MESH','ARMATURE'}:o.select_set(True)
    bpy.context.view_layer.objects.active=rig
    # Center export at origin; restore display position even if export fails.
    x=rig.location.x;rig.location.x=0
    who=rig.name.split()[0]
    for other in (monk,kid):
        ad=other.animation_data_create()
        for t in list(ad.nla_tracks):ad.nla_tracks.remove(t)
        if other is rig:
            for a in [a for a in bpy.data.actions if a.name.startswith(who+' ')]:
                t=ad.nla_tracks.new();t.name=a.name;t.strips.new(a.name,1,a)
    try:bpy.ops.export_scene.gltf(filepath=str(OUT/(who+'_'+stamp+'.glb')),export_format='GLB',use_selection=True,export_animations=True,export_animation_mode='NLA_TRACKS')
    finally:rig.location.x=x
for r in (monk,kid):
    for t in list(r.animation_data.nla_tracks):r.animation_data.nla_tracks.remove(t)
scene.render.filepath=str(OUT/('WXC_preview_'+stamp+'.png'));bpy.ops.render.render(write_still=True)
print('WXC editable blockout saved:',blend)
# Second preview: both characters mid-stride on their own Walk action.
for r in (monk,kid):r.animation_data.action=bpy.data.actions[r.name.split()[0]+' Walk']
scene.frame_set(7);scene.render.filepath=str(OUT/('WXC_preview_walk_'+stamp+'.png'));bpy.ops.render.render(write_still=True)
for r in (monk,kid):r.animation_data.action=None
scene.frame_set(1)
