from make_lqm import clear_tree_crowns

def tree(x,z,kind=0):
    return (kind,x,z,0,kind*16,100)

def square(x,z,r):
    return [(x-r,z-r),(x+r,z-r),(x+r,z+r),(x-r,z+r)]

wall = [(square(0,0,10),[])]
assert not clear_tree_crowns([tree(0,0),tree(10,0)],wall)
for kind in range(4):
    near,far = clear_tree_crowns([tree(13,0,kind),tree(20,0,kind)],wall)
    assert 24 <= near[-1] < 100 and far == tree(20,0,kind)
assert clear_tree_crowns([tree(0,0)],[(square(0,0,20),[square(0,0,10)])]) == [tree(0,0)]
assert not clear_tree_crowns([tree(479,0)],[(square(485,0,6),[])])
print("Crown clearance tests passed")
